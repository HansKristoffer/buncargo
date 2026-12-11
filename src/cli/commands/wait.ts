import { toError, typedSwitch } from "hanzio";
import { findMonorepoRoot } from "../../core/ports";
import type {
	RunAppEntry,
	RunAppMilestone,
	RunEntry,
} from "../../core/run-registry";
import {
	type CheckoutRunsWatch,
	REGISTRY_FALLBACK_MS,
	watchCheckoutRuns,
} from "../../core/run-registry-watch";
import { cliName } from "../../core/runtime-flags";
import { defineCommand } from "../command-spec";
import { SIGNAL_EXIT } from "../dev-interrupts";
import { formatSeconds, parseSinceDuration } from "../duration";
import { argumentsError } from "../errors";
import type { WaitAppJson, WaitSeedJson } from "../json-documents";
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
type WaitSignal = (typeof WAIT_SIGNALS)[number];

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

function isDown(app: RunAppEntry | undefined): boolean {
	return app?.status === "failed" || app?.status === "stopped";
}

/**
 * Whether the app's row settles a health wait: `ready` once it serves (or a
 * run reuses it), `failed` or `stopped` once it is down.
 */
export function healthVerdict(
	app: RunAppEntry | undefined,
): "ready" | "failed" | "stopped" | undefined {
	if (app?.status === "ready" || app?.status === "reused") return "ready";
	if (app?.status === "failed" || app?.status === "stopped") return app.status;
	return undefined;
}

/** How a {@link pollRuns} wait ended, with what its last read returned. */
type Polled<R, T> = { last: R } & (
	| { kind: "settled"; value: T }
	| { kind: "interrupted"; code: number }
	| { kind: "timed-out" }
);

/**
 * Call `read` each time `next` wakes (the registry changed, its fallback
 * ticked, a signal, the deadline) until `settle` answers: the one loop every
 * `wait` mode and `restart --wait` wait in. A signal wins over what the read
 * found, so one that arrived while it read is never answered from it; past
 * the deadline, the read still has its say first.
 */
export async function pollRuns<R, T>(
	read: () => Promise<R>,
	settle: (read: R) => T | undefined,
	options: {
		deadline: number;
		interrupted?: () => WaitSignal | undefined;
		next: (until: number) => Promise<unknown>;
	},
): Promise<Polled<R, T>> {
	for (;;) {
		const last = await read();
		const signal = options.interrupted?.();
		if (signal !== undefined) {
			return { last, kind: "interrupted", code: SIGNAL_EXIT[signal] };
		}
		const value = settle(last);
		if (value !== undefined) return { last, kind: "settled", value };
		if (Date.now() >= options.deadline) return { last, kind: "timed-out" };
		await options.next(options.deadline);
	}
}

/**
 * Watch this checkout's runs for `use`, woken by each rewrite of `runs.json`
 * and every couple of seconds for a run that died without writing. SIGINT and
 * SIGTERM are caught for as long: the first is `interrupted()`, and wakes it.
 */
async function watchingRuns<T>(
	root: string,
	use: (
		runs: CheckoutRunsWatch,
		interrupted: () => WaitSignal | undefined,
	) => Promise<T>,
): Promise<T> {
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
	try {
		return await use(runs, () => interrupted);
	} finally {
		for (const { signal, listener } of listeners) process.off(signal, listener);
		runs.close();
	}
}

/** A recorded step's identity, so each is reported once. */
export function milestoneKey(milestone: RunAppMilestone): string {
	return `${milestone.at}\n${milestone.text}`;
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
		const key = milestoneKey(milestone);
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
	const fresh = steps.filter((milestone) => !seen.has(milestoneKey(milestone)));
	for (const milestone of fresh) seen.add(milestoneKey(milestone));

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
): "succeeded" | "not-needed" | "failed" | "no-seed" | "run-ended" | "pending" {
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
	// Whether a run was there: "it ended" rather than "there was none".
	let sawRun = false;
	const polled = await watchingRuns(root, (runs, interrupted) =>
		pollRuns(
			async () => newestLiveRun(await runs.read().catch((): RunEntry[] => [])),
			(run) => {
				if (run) sawRun = true;
				const verdict = seedWaitVerdict(run);
				return verdict === "pending" ? undefined : verdict;
			},
			{ deadline: waitDeadline(timeoutSeconds), interrupted, next: runs.next },
		),
	);

	const run = polled.last;
	const seed = run?.seed;
	const what = seed ? `The seed (${seed.command})` : "The seed";
	const finish = (
		outcome: WaitSeedJson["outcome"],
		exitCode: number,
		message: string,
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
			if (outcome === "failed") log.hint(`Its output: ${cliName()} logs seed`);
		}
		return exitCode;
	};

	if (polled.kind === "interrupted") {
		return finish(
			"interrupted",
			polled.code,
			"Interrupted while waiting for the seed.",
		);
	}
	if (polled.kind === "timed-out") {
		return finish(
			"timed-out",
			WAIT_EXIT.timeout,
			`${what} did not end within ${timeoutSeconds}s.`,
		);
	}
	const verdict = polled.value;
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
	return finish(verdict, SEED_EXITS[verdict], message);
}

/** `--since`: a duration back from now (`30s`, `5m`) or a timestamp. */
export function parseStepSince(value: string, now: number): number | undefined {
	const ago = parseSinceDuration(value);
	if (ago !== undefined) return now - ago;
	const at = Date.parse(value);
	return Number.isNaN(at) ? undefined : at;
}

function findAppInRuns(
	entries: readonly RunEntry[],
	name: string,
	owner: boolean,
): RunAppEntry | undefined {
	// The newest run owns the app when a takeover left two entries behind.
	const newestFirst = [...entries].sort((a, b) =>
		b.startedAt.localeCompare(a.startedAt),
	);
	for (const run of newestFirst) {
		const app = run.apps.find(
			(entry) => entry.name === name && !(owner && entry.status === "reused"),
		);
		if (app) return app;
	}
	return undefined;
}

/**
 * The newest run's row for app `name`. `owner`: only a row of the run that
 * spawned it, which records its steps; a run reusing it records none.
 */
async function findApp(
	runs: CheckoutRunsWatch,
	name: string,
	owner: boolean,
): Promise<RunAppEntry | undefined> {
	const entries = await runs.read().catch((): RunEntry[] => []);
	return findAppInRuns(entries, name, owner);
}

/** Settled outcome of an {@link AppWait}. */
interface AppWaitSettled {
	outcome: WaitAppJson["outcome"];
	exitCode: number;
	message: string;
	hint?: string;
	/** Whether prose mode prints `message` as a success line (otherwise quiet on ok). */
	printSuccess?: boolean;
}

/** What one way of waiting for an app makes of its row. */
interface AppWait {
	mode: WaitAppJson["mode"];
	/** Read only rows of the run that spawned the app. */
	owner: boolean;
	/** What an interrupted wait was waiting for. */
	waitingFor: string;
	/** Milestones observed while waiting, in order. */
	steps: RunAppMilestone[];
	/** Warm paths last seen on the app (`--warmed`). */
	warm?: string[];
	/** The outcome once the row settles the wait; else `undefined`. */
	settle: (app: RunAppEntry | undefined) => AppWaitSettled | undefined;
	/** What a wait that timed out with the row there says. */
	timedOut: (app: RunAppEntry) => string;
}

/** `--app` alone: until the app is healthy. */
function healthWait(name: string, timeoutSeconds: number): AppWait {
	return {
		mode: "health",
		owner: false,
		waitingFor: name,
		steps: [],
		settle: (app) => {
			const verdict = healthVerdict(app);
			if (verdict === undefined) return undefined;
			if (verdict === "ready") {
				return {
					outcome: "ready",
					exitCode: WAIT_EXIT.ok,
					message: `${name} is ready.`,
				};
			}
			return {
				outcome: verdict,
				exitCode: WAIT_EXIT.failed,
				message: `${name} is ${verdict}.`,
			};
		},
		timedOut: () => `${name} did not become healthy within ${timeoutSeconds}s.`,
	};
}

/**
 * `--step`: until a step the app records from `sinceMs` on matches, printing
 * each step as it is seen.
 */
function stepWait(
	name: string,
	timeoutSeconds: number,
	step: { pattern: RegExp; sinceMs: number; startedMs: number },
	json: boolean,
): AppWait {
	const seen = new Set<string>();
	const steps: RunAppMilestone[] = [];
	return {
		mode: "step",
		owner: false,
		waitingFor: name,
		steps,
		settle: (app) => {
			const verdict = stepVerdict(app, { ...step, seen });
			for (const milestone of verdict.fresh) {
				steps.push(milestone);
				if (!json) log.line(`${name}: ${milestone.text}`);
			}
			return typedSwitch(verdict.kind, {
				reached: () => ({
					outcome: "reached" as const,
					exitCode: WAIT_EXIT.ok,
					message: `${name} reached step matching ${step.pattern}.`,
				}),
				failed: () => ({
					outcome: "step-failed" as const,
					exitCode: WAIT_EXIT.stepFailed,
					message: `${name} reported a failed step before ${step.pattern}.`,
					hint: `Its output: ${cliName()} logs ${name}`,
				}),
				down: () => ({
					outcome:
						app?.status === "stopped"
							? ("stopped" as const)
							: ("failed" as const),
					exitCode: WAIT_EXIT.failed,
					message: `${name} is ${app?.status}.`,
				}),
				pending: () => undefined,
			});
		},
		timedOut: () =>
			`${name} reported no step matching ${step.pattern} within ${timeoutSeconds}s.`,
	};
}

/**
 * `--warmed`: until every path of the app's `warm` list was warmed, those
 * warmed before the call included, printing each answer as it is seen.
 */
function warmedWait(
	name: string,
	timeoutSeconds: number,
	json: boolean,
): AppWait {
	const seen = new Set<string>();
	const steps: RunAppMilestone[] = [];
	const wait: AppWait = {
		mode: "warmed",
		owner: true,
		waitingFor: `${name} to warm`,
		steps,
		settle: (app) => {
			if (app?.warm) wait.warm = [...app.warm];
			const verdict = warmVerdict(app, seen);
			for (const milestone of verdict.fresh) {
				steps.push(milestone);
				if (!json) log.line(`${name}: ${milestone.text}`);
			}
			return typedSwitch(verdict.kind, {
				warmed: () => ({
					outcome: "warmed" as const,
					exitCode: WAIT_EXIT.ok,
					message: `${name} warmed ${app?.warm?.join(", ")}.`,
					printSuccess: true,
				}),
				failed: () => {
					const failedText = verdict.failed.map((step) => step.text).join("; ");
					return {
						outcome: "step-failed" as const,
						exitCode: WAIT_EXIT.stepFailed,
						message: `${name} did not warm: ${failedText}.`,
						hint: `Its output: ${cliName()} logs ${name}`,
					};
				},
				"no-warm": () => ({
					outcome: "no-warm" as const,
					exitCode: WAIT_EXIT.noSeed,
					message: `${name} has no warm list: nothing to wait for. Set \`warm\` on the app in dev.config.ts.`,
				}),
				down: () => ({
					outcome:
						app?.status === "stopped"
							? ("stopped" as const)
							: ("failed" as const),
					exitCode: WAIT_EXIT.failed,
					message: `${name} is ${app?.status}.`,
				}),
				pending: () => undefined,
			});
		},
		timedOut: (app) =>
			`${name} did not finish warming ${app.warm?.join(", ")} within ${timeoutSeconds}s.`,
	};
	return wait;
}

/**
 * Block until an app of this checkout's run settles `mode`.
 *
 * Reads the run registry, which is `dev`'s own record of readiness, rather
 * than probing: it is the same answer BuncargoBar shows, and it covers apps
 * reused from another terminal. `--hold` then stands in for a process that
 * must stay alive as long as the app does, which is what Shopify CLI's
 * generated web process needs: it treats its web command exiting as a crash.
 */
function waitFor(
	name: string,
	timeoutSeconds: number,
	mode: AppWait,
	hold: boolean,
	json: boolean,
): Promise<number> {
	const root = findMonorepoRoot();
	const finish = (settled: AppWaitSettled): number => {
		if (json) {
			const document = {
				version: 1,
				app: name,
				mode: mode.mode,
				outcome: settled.outcome,
				exitCode: settled.exitCode,
				message: settled.message,
				...(mode.steps.length > 0 ? { steps: mode.steps } : {}),
				...(mode.warm !== undefined ? { warm: mode.warm } : {}),
			} satisfies WaitAppJson;
			log.line(JSON.stringify(document, null, 2));
		} else if (settled.exitCode === WAIT_EXIT.ok) {
			if (settled.printSuccess) log.success(settled.message);
		} else {
			log.error(settled.message);
			if (settled.hint) log.hint(settled.hint);
		}
		return settled.exitCode;
	};
	return watchingRuns(root, async (runs, interrupted) => {
		const read = async () => {
			const live = await runs.read();
			return {
				hasLiveRun: live.length > 0,
				app: findAppInRuns(live, name, mode.owner),
			};
		};
		const polled = await pollRuns(
			read,
			({ hasLiveRun, app }) => {
				if (!hasLiveRun) {
					return {
						outcome: "run-ended" as const,
						exitCode: WAIT_EXIT.runEnded,
						message: `No live buncargo run in ${root}.`,
						hint: `Start one with \`${cliName()} dev --detach\`.`,
					};
				}
				return mode.settle(app);
			},
			{
				deadline: waitDeadline(timeoutSeconds),
				interrupted,
				next: runs.next,
			},
		);
		if (polled.kind === "interrupted") {
			return finish({
				outcome: "interrupted",
				exitCode: polled.code,
				message: `Interrupted while waiting for ${mode.waitingFor}.`,
			});
		}
		if (polled.kind === "timed-out") {
			return finish({
				outcome: "timed-out",
				exitCode: WAIT_EXIT.timeout,
				message: polled.last.app
					? mode.timedOut(polled.last.app)
					: `No buncargo run in ${root} has an app named ${name}.`,
			});
		}
		const exitCode = finish(polled.value);
		if (exitCode !== WAIT_EXIT.ok || !hold) return exitCode;

		// Held until the app or its whole run goes away, or we are told to
		// stop: the way the Shopify CLI ends the web process it runs, so 0.
		await pollRuns(
			() => findApp(runs, name, mode.owner),
			(app) => (!app || isDown(app) ? true : undefined),
			{
				deadline: Number.POSITIVE_INFINITY,
				interrupted,
				next: runs.next,
			},
		);
		return WAIT_EXIT.ok;
	});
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
				description: "One JSON document on stdout",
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
			"no live run of this checkout, or it ended before the app/seed settled",
		130: "interrupted before the app was healthy (Ctrl-C); 143 for SIGTERM",
	},
	json: "WaitSeedJson (--seed --json) | WaitAppJson (--app --json)",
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
		if (values.app === undefined)
			throw argumentsError(["--app (or --seed) is required"], "wait");
		if (values.json && values.hold) {
			throw argumentsError(["--json and --hold do not go together"], "wait");
		}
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
			return waitFor(
				values.app,
				timeout,
				warmedWait(values.app, timeout, values.json),
				false,
				values.json,
			);
		}
		const step = stepOption(values);
		const mode = step
			? stepWait(values.app, timeout, step, values.json)
			: healthWait(values.app, timeout);
		return waitFor(values.app, timeout, mode, values.hold, values.json);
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
