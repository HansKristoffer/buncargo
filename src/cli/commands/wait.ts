import { toError } from "hanzio";
import { findMonorepoRoot } from "../../core/ports";
import type {
	RunAppEntry,
	RunAppMilestone,
	RunEntry,
	RunSeedEntry,
} from "../../core/run-registry";
import {
	type CheckoutRunsWatch,
	REGISTRY_FALLBACK_MS,
	watchCheckoutRuns,
} from "../../core/run-registry-watch";
import { defineCommand } from "../command-spec";
import { SIGNAL_EXIT } from "../dev-interrupts";
import { formatSeconds, parseSinceDuration } from "../duration";
import { argumentsError } from "../errors";
import type { WaitSeedJson } from "../json-documents";
import * as log from "../log";

/**
 * 0 healthy (with `--step`: the step was reached; with `--warmed`: every
 * `warm` path was warmed; with `--seed`: the seed succeeded or was not
 * needed) · 1 failed or stopped (`--seed`: the seed failed) · 2 timed out
 * waiting · 3 with `--step`: a failed step came first (a rebuild that
 * failed); with `--warmed`: a path failed to warm · 4 nothing to wait for:
 * with `--seed`, the run runs no seed after its apps; with `--warmed`, the
 * app has no `warm` list · 5 with `--seed`: no run, or it ended before its
 * seed did · 128 + the signal when interrupted before that (130 Ctrl-C, 143
 * SIGTERM). A signal while `--hold` holds a healthy app exits 0.
 */
export const WAIT_EXIT = {
	ok: 0,
	failed: 1,
	timeout: 2,
	stepFailed: 3,
	noSeed: 4,
	runEnded: 5,
} as const;
const WAIT_SIGNALS = ["SIGINT", "SIGTERM"] as const;
export type WaitSignal = (typeof WAIT_SIGNALS)[number];

/** How long `--timeout` waits by default, in seconds; 0 waits forever. */
export const DEFAULT_WAIT_SECONDS = 120;

/** `--timeout <seconds>`, as `wait` and `restart --wait` take it. */
export function validateTimeoutSeconds(value: string): string | undefined {
	return /^\d+$/.test(value)
		? undefined
		: `--timeout expects whole seconds, got "${value}"`;
}

/** When a wait of `seconds` (0: forever) that begins now gives up. */
export function waitDeadline(seconds: number): number {
	return seconds === 0 ? Number.POSITIVE_INFINITY : Date.now() + seconds * 1000;
}

function isUp(app: RunAppEntry | undefined): boolean {
	return app?.status === "ready" || app?.status === "reused";
}

function isDown(app: RunAppEntry | undefined): boolean {
	return app?.status === "failed" || app?.status === "stopped";
}

export type WaitVerdict =
	| { kind: "healthy" }
	| { kind: "down" }
	| { kind: "interrupted"; code: number }
	| { kind: "timed-out" }
	| { kind: "poll-again" };

/**
 * What one poll of the registry means. A signal wins over what the poll
 * read: one that arrived while it read was answered "healthy" when the app
 * came up in that same poll, and "failed" otherwise.
 */
export function waitVerdict(input: {
	app: RunAppEntry | undefined;
	interrupted: WaitSignal | undefined;
	pastDeadline: boolean;
}): WaitVerdict {
	if (input.interrupted !== undefined) {
		return { kind: "interrupted", code: SIGNAL_EXIT[input.interrupted] };
	}
	if (isUp(input.app)) return { kind: "healthy" };
	if (isDown(input.app)) return { kind: "down" };
	if (input.pastDeadline) return { kind: "timed-out" };
	return { kind: "poll-again" };
}

/** A wait's end: every {@link WaitVerdict} but polling again. */
export type WaitOutcome = Exclude<WaitVerdict, { kind: "poll-again" }>;

/** What a poll read, for a {@link pollApp} judge. */
interface PollState {
	interrupted: WaitSignal | undefined;
	pastDeadline: boolean;
}

/**
 * Read `find` (the app's row in the registry, `undefined` while there is
 * none to read) each time `next` wakes (the registry changed, its fallback
 * ticked, or the deadline came) until `judge` settles: the one loop
 * `wait --app`, `wait --step` and `restart --wait` wait in.
 */
async function pollApp<T>(
	find: () => Promise<RunAppEntry | undefined>,
	judge: (app: RunAppEntry | undefined, state: PollState) => T | undefined,
	options: {
		deadline: number;
		interrupted: () => WaitSignal | undefined;
		next: (until: number) => Promise<unknown>;
	},
): Promise<T> {
	for (;;) {
		const app = await find();
		const settled = judge(app, {
			interrupted: options.interrupted(),
			pastDeadline: Date.now() >= options.deadline,
		});
		if (settled !== undefined) return settled;
		await options.next(options.deadline);
	}
}

/** {@link pollApp} until {@link waitVerdict} settles: healthy, down, interrupted or timed out. */
export function pollAppReadiness(
	find: () => Promise<RunAppEntry | undefined>,
	options: Parameters<typeof pollApp>[2],
): Promise<WaitOutcome> {
	return pollApp(
		find,
		(app, state) => {
			const verdict = waitVerdict({ app, ...state });
			return verdict.kind === "poll-again" ? undefined : verdict;
		},
		options,
	);
}

/**
 * What `wait --step` makes of the app's row: the steps it recorded at or
 * after `sinceMs` that `seen` does not hold yet (added to it, in order), and
 * whether one matched `pattern` (`reached`) or failed (`failed`). Of the steps
 * recorded before the wait began (`startedMs`, earlier with `--since`) the
 * newest decides, so a failed build from before the fix does not outrank the
 * reload that followed it; of those since, the first, so a reload a failed
 * build still set off never reads as reached.
 */
export function stepVerdict(
	app: RunAppEntry | undefined,
	input: {
		pattern: RegExp;
		sinceMs: number;
		seen: Set<string>;
		/** When the wait began. Default: `sinceMs`. */
		startedMs?: number;
	},
): {
	kind: "reached" | "failed" | "down" | "pending";
	fresh: RunAppMilestone[];
} {
	const fresh: RunAppMilestone[] = [];
	let decided: "reached" | "failed" | undefined;
	for (const milestone of app?.milestones ?? []) {
		const at = Date.parse(milestone.at);
		const key = `${milestone.at}\n${milestone.text}`;
		if (Number.isNaN(at) || at < input.sinceMs || input.seen.has(key)) {
			continue;
		}
		input.seen.add(key);
		fresh.push(milestone);
		// A failed step never counts as reached, even when its text matches.
		const says = milestone.failed
			? "failed"
			: input.pattern.test(milestone.text)
				? "reached"
				: undefined;
		if (!says) continue;
		if (at < (input.startedMs ?? input.sinceMs)) decided = says;
		else return { kind: says, fresh };
	}
	if (decided) return { kind: decided, fresh };
	return { kind: isDown(app) ? "down" : "pending", fresh };
}

/**
 * What `wait --warmed` makes of the app's row: `warmed` once every path of
 * its `warm` list has a `warmed <path> in …` step from its current process
 * (a restart warms again, and starts its steps over), `failed` once one
 * failed to warm, `no-warm` for an app without the list. `fresh` holds the
 * warm-up steps `seen` did not hold yet (added to it), in order.
 */
export function warmVerdict(
	app: RunAppEntry | undefined,
	seen: Set<string>,
): {
	kind: "warmed" | "failed" | "no-warm" | "down" | "pending";
	fresh: RunAppMilestone[];
	failed: RunAppMilestone[];
} {
	const paths = app?.warm ?? [];
	const steps = (app?.milestones ?? []).filter((milestone) =>
		paths.some((path) => warmStepPath(milestone, path)),
	);
	const fresh = steps.filter(
		(milestone) => !seen.has(`${milestone.at}\n${milestone.text}`),
	);
	for (const milestone of fresh) seen.add(`${milestone.at}\n${milestone.text}`);

	if (!app) return { kind: "pending", fresh, failed: [] };
	if (isDown(app)) return { kind: "down", fresh, failed: [] };
	if (paths.length === 0) return { kind: "no-warm", fresh, failed: [] };
	const failed = steps.filter((milestone) => milestone.failed);
	if (failed.length > 0) return { kind: "failed", fresh, failed };
	const warmed = paths.every((path) =>
		steps.some((milestone) => warmStepPath(milestone, path)),
	);
	return { kind: warmed ? "warmed" : "pending", fresh, failed: [] };
}

/** Whether `milestone` is the warm-up's answer for `path` (see `warm-up.ts`). */
function warmStepPath(milestone: RunAppMilestone, path: string): boolean {
	return milestone.failed
		? milestone.text.startsWith(`warming ${path} `)
		: milestone.text.startsWith(`warmed ${path} in `);
}

/** What `wait --seed` makes of one read of the checkout's runs. */
export type SeedWaitVerdict =
	"succeeded" | "not-needed" | "failed" | "no-seed" | "run-ended" | "pending";

/** The checkout's newest run that has not ended. */
export function newestLiveRun<
	T extends Pick<RunEntry, "startedAt" | "lifecycle">,
>(runs: readonly T[]): T | undefined {
	return runs
		.filter((entry) => entry.lifecycle.state === "live")
		.toSorted((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
}

/**
 * The run's latest seed (its own or a rerun): how it ended, or `pending`
 * while it runs or the run has yet to start it (`seedPlanned`). A run with
 * neither never seeds after its apps.
 */
export function seedWaitVerdict(
	run: Pick<RunEntry, "seed" | "seedPlanned"> | undefined,
): SeedWaitVerdict {
	if (!run) return "run-ended";
	if (!run.seed) return run.seedPlanned ? "pending" : "no-seed";
	return run.seed.status === "running" ? "pending" : run.seed.status;
}

const SEED_EXITS = {
	succeeded: WAIT_EXIT.ok,
	"not-needed": WAIT_EXIT.ok,
	failed: WAIT_EXIT.failed,
	"no-seed": WAIT_EXIT.noSeed,
	"run-ended": WAIT_EXIT.runEnded,
} as const;

/**
 * `--seed`: until the run's latest seed ended. Returns at once when it
 * already has.
 */
async function waitForSeed(
	timeoutSeconds: number,
	json: boolean,
): Promise<number> {
	const root = findMonorepoRoot();
	const deadline = waitDeadline(timeoutSeconds);
	const runs = watchCheckoutRuns(root, { fallbackMs: REGISTRY_FALLBACK_MS });
	let interrupted: WaitSignal | undefined;
	const listeners = WAIT_SIGNALS.map((signal) => {
		const listener = () => {
			interrupted ??= signal;
			runs.wake();
		};
		process.on(signal, listener);
		return { signal, listener };
	});
	// Whether a run was there: "it ended" rather than "there was none".
	let sawRun = false;

	const finish = (
		outcome: WaitSeedJson["outcome"],
		exitCode: number,
		message: string,
		seed?: RunSeedEntry,
	) => {
		if (json) {
			const document = {
				outcome,
				exitCode,
				...(seed ? { seed } : {}),
			} satisfies WaitSeedJson;
			log.line(JSON.stringify(document, null, 2));
		} else if (exitCode === WAIT_EXIT.ok) {
			log.success(message);
		} else {
			log.error(message);
			if (outcome === "failed") log.hint("Its output: buncargo logs seed");
		}
		return exitCode;
	};

	try {
		for (;;) {
			const run = newestLiveRun(await runs.read().catch((): RunEntry[] => []));
			const verdict = seedWaitVerdict(run);
			if (run) sawRun = true;
			const seed = run?.seed;
			const what = seed ? `The seed (${seed.command})` : "The seed";

			if (interrupted !== undefined) {
				return finish(
					"interrupted",
					SIGNAL_EXIT[interrupted],
					"Interrupted while waiting for the seed.",
					seed,
				);
			}
			if (verdict !== "pending") {
				const took =
					seed?.durationMs === undefined
						? ""
						: ` ${verdict === "failed" ? "after" : "in"} ${formatSeconds(seed.durationMs)}`;
				const message = {
					succeeded: `${what} succeeded${took}.`,
					"not-needed": `${what} was not needed (seed.check found data).`,
					failed: `${what} failed${took}.`,
					"no-seed": `This run (pid ${run?.pid}) runs no seed after its apps; a seed before them had finished when dev --detach returned.`,
					"run-ended": sawRun
						? "The run ended before its seed did."
						: `No buncargo run in ${root}.`,
				}[verdict];
				return finish(verdict, SEED_EXITS[verdict], message, seed);
			}
			if (Date.now() >= deadline) {
				return finish(
					"timed-out",
					WAIT_EXIT.timeout,
					`${what} did not end within ${timeoutSeconds}s.`,
					seed,
				);
			}
			await runs.next(deadline);
		}
	} finally {
		for (const { signal, listener } of listeners) process.off(signal, listener);
		runs.close();
	}
}

/** `--since`: a duration back from now (`30s`, `5m`) or a timestamp. */
export function parseStepSince(value: string, now: number): number | undefined {
	const ago = parseSinceDuration(value);
	if (ago !== undefined) return now - ago;
	const at = Date.parse(value);
	return Number.isNaN(at) ? undefined : at;
}

async function findApp(
	runs: CheckoutRunsWatch,
	name: string,
	options: { owner?: boolean } = {},
) {
	return newestApp(
		await runs.read().catch((): RunEntry[] => []),
		name,
		options,
	);
}

/**
 * The newest run's row for app `name`. `owner`: only a row of the run that
 * spawned it, which records its steps; a run reusing it records none.
 */
function newestApp(
	runs: RunEntry[],
	name: string,
	options: { owner?: boolean } = {},
) {
	// The newest run owns the app when a takeover left two entries behind.
	const newestFirst = runs.sort((a, b) =>
		b.startedAt.localeCompare(a.startedAt),
	);
	for (const run of newestFirst) {
		const app = run.apps.find(
			(entry) =>
				entry.name === name && !(options.owner && entry.status === "reused"),
		);
		if (app) return { run, app };
	}
	return undefined;
}

/**
 * Block until an app of this checkout's run is healthy.
 *
 * Reads the run registry, which is `dev`'s own record of readiness, rather
 * than probing: it is the same answer BuncargoBar shows, and it covers apps
 * reused from another terminal. `--hold` then stands in for a process that
 * must stay alive as long as the app does, which is what Shopify CLI's
 * generated web process needs: it treats its web command exiting as a crash.
 */
async function waitFor(
	name: string,
	timeoutSeconds: number,
	hold: boolean,
	step: { pattern: RegExp; sinceMs: number; startedMs?: number } | undefined,
	warmed = false,
): Promise<number> {
	const root = findMonorepoRoot();
	const deadline = waitDeadline(timeoutSeconds);

	// Woken by each rewrite of `runs.json`, and every couple of seconds
	// for a run that died without writing.
	const runs = watchCheckoutRuns(root, { fallbackMs: REGISTRY_FALLBACK_MS });

	// The first signal; it also wakes the wait for the next change.
	let interrupted: WaitSignal | undefined;
	const listeners = WAIT_SIGNALS.map((signal) => {
		const listener = () => {
			interrupted ??= signal;
			runs.wake();
		};
		process.on(signal, listener);
		return { signal, listener };
	});

	try {
		if (step) {
			return await waitForStep(root, runs, name, step, {
				deadline,
				timeoutSeconds,
				interrupted: () => interrupted,
			});
		}
		if (warmed) {
			return await waitForWarmed(root, runs, name, {
				deadline,
				timeoutSeconds,
				interrupted: () => interrupted,
			});
		}
		let found: ReturnType<typeof newestApp>;
		const verdict = await pollAppReadiness(
			async () => {
				found = await findApp(runs, name);
				return found?.app;
			},
			{ deadline, interrupted: () => interrupted, next: runs.next },
		);
		if (verdict.kind === "interrupted") {
			log.error(`Interrupted while waiting for ${name}.`);
			return verdict.code;
		}
		if (verdict.kind === "down") {
			log.error(`${name} is ${found?.app.status}.`);
			return WAIT_EXIT.failed;
		}
		if (verdict.kind === "timed-out") {
			log.error(
				found
					? `${name} did not become healthy within ${timeoutSeconds}s.`
					: `No buncargo run in ${root} has an app named ${name}.`,
			);
			return WAIT_EXIT.timeout;
		}

		if (!hold) return WAIT_EXIT.ok;

		// Held until the app or its whole run goes away, or we are told to
		// stop: the way the Shopify CLI ends the web process it runs, so 0.
		while (interrupted === undefined) {
			const found = await findApp(runs, name);
			if (!found || isDown(found.app)) break;
			await runs.next();
		}
		return WAIT_EXIT.ok;
	} finally {
		for (const { signal, listener } of listeners) process.off(signal, listener);
		runs.close();
	}
}

/**
 * `--step`: read the app's row on each registry change until a step it
 * records from `sinceMs` on matches, printing each step as it is seen.
 */
async function waitForStep(
	root: string,
	runs: CheckoutRunsWatch,
	name: string,
	step: { pattern: RegExp; sinceMs: number; startedMs?: number },
	options: {
		deadline: number;
		timeoutSeconds: number;
		interrupted: () => WaitSignal | undefined;
	},
): Promise<number> {
	const seen = new Set<string>();
	let found: ReturnType<typeof newestApp>;
	const find = async () => {
		found = await findApp(runs, name);
		return found?.app;
	};
	return pollApp(
		find,
		(app, { interrupted, pastDeadline }) => {
			if (interrupted !== undefined) {
				log.error(`Interrupted while waiting for ${name}.`);
				return SIGNAL_EXIT[interrupted];
			}
			const verdict = stepVerdict(app, { ...step, seen });
			for (const milestone of verdict.fresh) {
				log.line(`${name}: ${milestone.text}`);
			}
			if (verdict.kind === "reached") return WAIT_EXIT.ok;
			if (verdict.kind === "failed") {
				log.error(`${name} reported a failed step before ${step.pattern}.`);
				log.hint(`Its output: buncargo logs ${name}`);
				return WAIT_EXIT.stepFailed;
			}
			if (verdict.kind === "down") {
				log.error(`${name} is ${app?.status}.`);
				return WAIT_EXIT.failed;
			}
			if (!pastDeadline) return undefined;
			log.error(
				found
					? `${name} reported no step matching ${step.pattern} within ${options.timeoutSeconds}s.`
					: `No buncargo run in ${root} has an app named ${name}.`,
			);
			return WAIT_EXIT.timeout;
		},
		{ ...options, next: (until) => runs.next(until) },
	);
}

/**
 * `--warmed`: read the app's row on each registry change until every path of
 * its `warm` list was warmed, those warmed before the call included, printing
 * each answer as it is seen.
 */
async function waitForWarmed(
	root: string,
	runs: CheckoutRunsWatch,
	name: string,
	options: {
		deadline: number;
		timeoutSeconds: number;
		interrupted: () => WaitSignal | undefined;
	},
): Promise<number> {
	const seen = new Set<string>();
	let found: ReturnType<typeof newestApp>;
	const find = async () => {
		found = await findApp(runs, name, { owner: true });
		return found?.app;
	};
	return pollApp(
		find,
		(app, { interrupted, pastDeadline }) => {
			if (interrupted !== undefined) {
				log.error(`Interrupted while waiting for ${name} to warm.`);
				return SIGNAL_EXIT[interrupted];
			}
			const verdict = warmVerdict(app, seen);
			for (const milestone of verdict.fresh) {
				log.line(`${name}: ${milestone.text}`);
			}
			switch (verdict.kind) {
				case "warmed":
					log.success(`${name} warmed ${app?.warm?.join(", ")}.`);
					return WAIT_EXIT.ok;
				case "failed":
					log.error(
						`${name} did not warm: ${verdict.failed.map((step) => step.text).join("; ")}.`,
					);
					log.hint(`Its output: buncargo logs ${name}`);
					return WAIT_EXIT.stepFailed;
				case "no-warm":
					log.error(
						`${name} has no warm list: nothing to wait for. Set \`warm\` on the app in dev.config.ts.`,
					);
					return WAIT_EXIT.noSeed;
				case "down":
					log.error(`${name} is ${app?.status}.`);
					return WAIT_EXIT.failed;
				case "pending":
					break;
			}
			if (!pastDeadline) return undefined;
			log.error(
				found
					? `${name} did not finish warming ${app?.warm?.join(", ")} within ${options.timeoutSeconds}s.`
					: `No buncargo run in ${root} has an app named ${name}.`,
			);
			return WAIT_EXIT.timeout;
		},
		{ ...options, next: (until) => runs.next(until) },
	);
}

export const waitCommand = defineCommand({
	spec: {
		name: "wait",
		usage: "wait --app=<name> | --seed [options]",
		summary:
			"Block until an app of this checkout's run is healthy, reaches a step or has warmed its pages, or its seed ended",
		flags: {
			app: {
				kind: "string",
				value: "<name>",
				description: "The app to wait for (required)",
			},
			timeout: {
				kind: "string",
				value: "<seconds>",
				description: "Give up after this long; 0 waits forever (default: 120)",
				validate: validateTimeoutSeconds,
			},
			hold: {
				kind: "boolean",
				description: "Once healthy, stay alive until the run stops",
			},
			seed: {
				kind: "boolean",
				description:
					"Wait for the run's latest seed (its own or a rerun) to end instead of an app",
			},
			json: {
				kind: "boolean",
				description: "With --seed: one JSON document on stdout",
			},
			step: {
				kind: "string",
				value: "<regex>",
				description:
					"Wait for a step the app records (status shows them; plain text works) instead of health",
				validate: (value) => {
					try {
						new RegExp(value);
						return undefined;
					} catch (error) {
						return `--step is not a regular expression: ${toError(error).message}`;
					}
				},
			},
			warmed: {
				kind: "boolean",
				description:
					"Wait until every path of the app's warm list was warmed, before the call included, instead of health",
			},
			since: {
				kind: "string",
				value: "<when>",
				description:
					"With --step: count steps from this long ago (30s, 5m) or this timestamp (default: now)",
				validate: (value) =>
					parseStepSince(value, Date.now()) === undefined
						? `--since expects a duration like 30s or 5m, or a timestamp, got "${value}"`
						: undefined,
			},
		},
		examples: [
			{
				command: "buncargo wait --app=api && bunx playwright test",
				description: "Test once this checkout's API is up",
			},
			{
				command: "buncargo dev --detach && buncargo wait --seed",
				description:
					"Start the run and return once its seed.afterApps seed has succeeded",
			},
			{
				command: "buncargo wait --app=admin --warmed",
				description:
					"Return once every page in admin's warm list has compiled, even if that was before the call",
			},
			{
				command: 'buncargo wait --app=firebase --step="functions reloaded"',
				description:
					"Right after editing a function: wait until the emulator reloaded the rebuilt bundle",
			},
		],
	},
	exits: {
		[WAIT_EXIT.ok]:
			"healthy (and, with --hold, a signal after that); with --step, the step was reached",
		[WAIT_EXIT.failed]: "the app failed or stopped, or bad arguments",
		[WAIT_EXIT.timeout]: "timed out waiting",
		[WAIT_EXIT.stepFailed]:
			"--step: the app reported a failed step first (a rebuild or reload that failed); --warmed: a path failed to warm",
		[WAIT_EXIT.noSeed]:
			"--seed: the run runs no seed after its apps; --warmed: the app has no warm list",
		[WAIT_EXIT.runEnded]:
			"--seed: no run of this checkout, or it ended before its seed did",
		130: "interrupted before the app was healthy (Ctrl-C); 143 for SIGTERM",
	},
	run: ({ values }) => {
		const timeout = Number(values.timeout ?? DEFAULT_WAIT_SECONDS);
		if (values.seed) {
			const others = (
				["app", "step", "since", "hold", "warmed"] as const
			).filter((flag) => values[flag] !== undefined && values[flag] !== false);
			if (others.length > 0) {
				throw argumentsError(
					others.map((flag) => `--seed and --${flag} do not go together`),
					"wait",
				);
			}
			return waitForSeed(timeout, values.json);
		}
		if (values.json) throw argumentsError(["--json needs --seed"], "wait");
		if (values.app === undefined)
			throw argumentsError(["--app (or --seed) is required"], "wait");
		if (values.warmed) {
			const others = (["step", "since", "hold"] as const).filter(
				(flag) => values[flag] !== undefined && values[flag] !== false,
			);
			if (others.length > 0) {
				throw argumentsError(
					others.map((flag) => `--warmed and --${flag} do not go together`),
					"wait",
				);
			}
			return waitFor(values.app, timeout, false, undefined, true);
		}
		return waitFor(values.app, timeout, values.hold, stepOption(values));
	},
});

/** `--step` and `--since`, with the checks across flags. */
function stepOption(values: {
	step?: string;
	since?: string;
	hold: boolean;
}): { pattern: RegExp; sinceMs: number; startedMs: number } | undefined {
	if (values.step === undefined) {
		if (values.since !== undefined) {
			throw argumentsError(["--since needs --step"], "wait");
		}
		return undefined;
	}
	if (values.hold) {
		throw argumentsError(["--step and --hold do not go together"], "wait");
	}
	// Both checked by the flags' own `validate`.
	const now = Date.now();
	return {
		pattern: new RegExp(values.step),
		startedMs: now,
		sinceMs:
			values.since === undefined
				? now
				: (parseStepSince(values.since, now) ?? now),
	};
}
