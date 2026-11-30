import { toError } from "hanzio";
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
import { defineCommand } from "../command-spec";
import { SIGNAL_EXIT } from "../dev-interrupts";
import { parseSinceDuration } from "../duration";
import { argumentsError } from "../errors";
import * as log from "../log";

/**
 * 0 healthy (with `--step`: the step was reached) · 1 failed or stopped · 2
 * timed out waiting · 3 with `--step`: a failed step came first (a rebuild
 * that failed) · 128 + the signal when interrupted before that (130 Ctrl-C,
 * 143 SIGTERM). A signal while `--hold` holds a healthy app exits 0.
 */
export const WAIT_EXIT = {
	ok: 0,
	failed: 1,
	timeout: 2,
	stepFailed: 3,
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

/** `--since`: a duration back from now (`30s`, `5m`) or a timestamp. */
export function parseStepSince(value: string, now: number): number | undefined {
	const ago = parseSinceDuration(value);
	if (ago !== undefined) return now - ago;
	const at = Date.parse(value);
	return Number.isNaN(at) ? undefined : at;
}

async function findApp(runs: CheckoutRunsWatch, name: string) {
	return newestApp(await runs.read().catch((): RunEntry[] => []), name);
}

function newestApp(runs: RunEntry[], name: string) {
	// The newest run owns the app when a takeover left two entries behind.
	const newestFirst = runs.sort((a, b) =>
		b.startedAt.localeCompare(a.startedAt),
	);
	for (const run of newestFirst) {
		const app = run.apps.find((entry) => entry.name === name);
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

export const waitCommand = defineCommand({
	spec: {
		name: "wait",
		usage: "wait --app=<name> [options]",
		summary:
			"Block until an app of this checkout's run is healthy or reaches a step",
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
			"--step: the app reported a failed step first (a rebuild or reload that failed)",
		130: "interrupted before the app was healthy (Ctrl-C); 143 for SIGTERM",
	},
	run: ({ values }) => {
		if (values.app === undefined)
			throw argumentsError(["--app is required"], "wait");
		return waitFor(
			values.app,
			Number(values.timeout ?? DEFAULT_WAIT_SECONDS),
			values.hold,
			stepOption(values),
		);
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
