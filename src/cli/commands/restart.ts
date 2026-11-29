import { promiseTimeout, typedSwitch } from "hanzio";
import { findMonorepoRoot } from "../../core/ports";
import { DEFAULT_STOP_GRACE_MS } from "../../core/process/terminate";
import {
	findRunsByRoot,
	type RunAppEntry,
	type RunEntry,
	type RunSeedEntry,
} from "../../core/run-registry";
import { defineCommand } from "../command-spec";
import { runsThatCanStart } from "../dev-late-start";
import { argumentsError } from "../errors";
import type { RestartJson, RestartResultJson } from "../json-documents";
import * as log from "../log";
import {
	awaitRestartReply,
	awaitRestartTaken,
	requestRestart,
	withdrawRestartRequest,
} from "../restart-requests";
import {
	DEFAULT_WAIT_SECONDS,
	pollAppReadiness,
	validateTimeoutSeconds,
	waitDeadline,
} from "./wait";

/** One meaning each, as `stop` and `send` use them; 4 to 6 only with `--wait`. */
export const RESTART_EXIT = {
	ok: 0,
	failed: 1,
	notFound: 2,
	refused: 3,
	notReady: 4,
	timedOut: 5,
	seedFailed: 6,
} as const;

export interface RestartTimeouts {
	/** How long the run has to take the request (watched via `fs.watch`). */
	takenMs: number;
	/** How long it then has to answer, on top of the app's stop grace. */
	answerMs: number;
	/** How often `--wait` reads the run registry. */
	pollMs: number;
}

export const RESTART_TIMEOUTS: RestartTimeouts = {
	takenMs: 5_000,
	answerMs: 10_000,
	pollMs: 500,
};

/** The exit code of each outcome. */
const OUTCOME_EXIT: Record<RestartResultJson["outcome"], number> = {
	restarted: RESTART_EXIT.ok,
	started: RESTART_EXIT.ok,
	failed: RESTART_EXIT.failed,
	"not-found": RESTART_EXIT.notFound,
	refused: RESTART_EXIT.refused,
};

type WaitResult = NonNullable<RestartResultJson["wait"]>;

/** The exit code of an answer, and of what `--wait` saw after it. */
export function restartExit(result: RestartResultJson): number {
	const answered = OUTCOME_EXIT[result.outcome];
	if (answered !== RESTART_EXIT.ok || !result.wait) return answered;

	const { app, seed } = result.wait;
	if (app === "timed-out" || seed === "timed-out") return RESTART_EXIT.timedOut;
	if (app !== "ready" || seed === "run-ended") return RESTART_EXIT.notReady;
	if (seed === "failed") return RESTART_EXIT.seedFailed;
	return RESTART_EXIT.ok;
}

/**
 * `buncargo restart <app>`: what `r` does in the TUI, for a run in stream mode
 * (another terminal, a script, an agent). The run itself does the restart, so
 * only it re-reads env and keeps the app's pane and log. An app the run left
 * out (not in its `--apps` or profile) is started in it instead.
 *
 * Returns once the run answers: the app's process was replaced, or its start
 * began, so `restart && wait --app` waits for the new one; or why not. Asked
 * while the run is still starting (its seed, a later wave), the run queues
 * it and the command waits for as long as the run lives. With `wait`
 * (seconds, 0 for ever) it returns once the app is ready, or not, and the
 * seed rerun after it (`ephemeralData`) has ended. A library `start()` takes
 * no requests: exit 3, with the request withdrawn. Stops at the first app
 * that did not restart; `json` prints every answer so far as one
 * {@link RestartJson} instead of lines.
 */
export async function restartApps(
	input: {
		root: string;
		session: string | undefined;
		names: readonly string[];
		json: boolean;
		wait: number | undefined;
	},
	timeouts: RestartTimeouts,
): Promise<number> {
	const runs = (await findRunsByRoot(input.root)).filter(
		(run) => !input.session || run.sessionId === input.session,
	);
	const say = input.json ? () => {} : log.info;

	const results: RestartResultJson[] = [];
	let exitCode: number = RESTART_EXIT.ok;
	for (const name of input.names) {
		const asked = await restartApp(runs, input.root, name, timeouts, say);
		let result = asked.result;
		if (!input.json) printResult(result);

		const answered = OUTCOME_EXIT[result.outcome] === RESTART_EXIT.ok;
		if (answered && asked.run && input.wait !== undefined) {
			const wait = await waitForApp(asked.run, name, {
				before: asked.before,
				reseed: result.reseed,
				requestedAt: asked.requestedAt,
				deadline: waitDeadline(input.wait),
				pollMs: timeouts.pollMs,
			});
			result = { ...result, wait };
			if (!input.json) printWait(name, result, input.wait);
		}
		results.push(result);

		exitCode = restartExit(result);
		if (exitCode !== RESTART_EXIT.ok) break;
	}

	if (input.json) {
		const document: RestartJson = { version: 1, exitCode, results };
		log.line(JSON.stringify(document, null, 2));
	}
	return exitCode;
}

function printResult(result: RestartResultJson): void {
	if (OUTCOME_EXIT[result.outcome] === RESTART_EXIT.ok) {
		log.success(result.message);
	} else {
		log.error(result.message);
	}
	for (const hint of result.hints) log.hint(hint);
}

function printWait(
	name: string,
	result: RestartResultJson,
	seconds: number,
): void {
	const wait = result.wait;
	if (!wait) return;

	const within = `within ${seconds}s (--timeout)`;
	const appLine = typedSwitch(wait.app, {
		ready: () => `${name} is ready.`,
		failed: () => `${name} failed instead of becoming ready.`,
		stopped: () => `${name} stopped instead of becoming ready.`,
		"run-ended": () => `The run ended before ${name} was ready.`,
		"timed-out": () => `${name} was not ready ${within}.`,
	});
	if (wait.app === "ready") log.success(appLine);
	else {
		log.error(appLine);
		log.hint(`Its output: buncargo logs ${name}`);
	}

	if (!wait.seed) return;
	const seed = result.reseed ?? "the seed";
	const seedLine = typedSwitch(wait.seed, {
		succeeded: () => `The seed rerun (${seed}) finished.`,
		failed: () => `The seed rerun (${seed}) failed.`,
		"run-ended": () =>
			`The run ended before the seed rerun (${seed}) finished.`,
		"timed-out": () => `The seed rerun (${seed}) had not finished ${within}.`,
	});
	if (wait.seed === "succeeded") log.success(seedLine);
	else {
		log.error(seedLine);
		log.hint("Its output: buncargo logs seed");
	}
}

/** What one request came to, and what `--wait` needs to follow it. */
interface Asked {
	result: RestartResultJson;
	/** The run that answered. */
	run?: RunEntry;
	/** The app's pid before the request: `--wait` reads only a newer process. */
	before?: number;
	requestedAt: string;
}

async function restartApp(
	runs: readonly RunEntry[],
	root: string,
	name: string,
	timeouts: RestartTimeouts,
	say: (line: string) => void,
): Promise<Asked> {
	const requestedAt = new Date().toISOString();
	const result = (
		outcome: RestartResultJson["outcome"],
		message: string,
		hints: string[] = [],
	): RestartResultJson => ({ app: name, outcome, message, hints });
	const alone = (answer: RestartResultJson): Asked => ({
		result: answer,
		requestedAt,
	});

	const running = runs.find((entry) =>
		entry.apps.some((app) => app.name === name && app.pid !== undefined),
	);
	const row = running?.apps.find((app) => app.name === name);
	const starting = running === undefined;

	// Not running: the run listing it has begun its start; otherwise the
	// run that spawned apps can start it, if only one did.
	const listing = runs.find((entry) =>
		entry.apps.some((app) => app.name === name),
	);
	const spawning = runsThatCanStart(runs);
	if (!running && !listing && spawning.length > 1) {
		return alone(
			result(
				"failed",
				`${name} is not running, and ${spawning.length} runs of ${root} could start it.`,
				["Pass --run=<session> (from `buncargo runs`)."],
			),
		);
	}

	const run = running ?? listing ?? spawning[0];
	if (!run) {
		return alone(
			result("not-found", `No run of ${root} started "${name}".`, [
				"`buncargo runs` shows what is active.",
			]),
		);
	}
	const before = run.apps.find((app) => app.name === name)?.pid;

	const id = requestRestart(run.root, run.sessionId, name);
	const taken = await awaitRestartTaken(
		run.root,
		run.sessionId,
		timeouts.takenMs,
	);
	if (!taken) {
		withdrawRestartRequest(run.root, run.sessionId, id);
		const which = starting ? "The run" : `The run that started ${name}`;
		const done = starting ? "started" : "restarted";
		return alone(
			result(
				"refused",
				`${which} (pid ${run.pid}) takes no restart requests: it is a script's \`start()\`, not \`buncargo dev\`. Nothing was ${done}.`,
				[
					`Restart it from that script, or stop it (\`buncargo stop ${name}\`) and start it with \`buncargo dev\`.`,
				],
			),
		);
	}

	// The old process gets its stop grace before the new one spawns.
	const answerMs =
		timeouts.answerMs + (row?.stopGraceMs ?? DEFAULT_STOP_GRACE_MS);
	// What the run was still doing when it queued the request.
	let waitedFor = "its startup";
	const answer = await awaitRestartReply(run.root, run.sessionId, id, {
		answerMs,
		runAlive: async () => (await readRun(run)) !== undefined,
		onQueued: async () => {
			const seed = (await readRun(run))?.seed;
			if (seed?.status === "running") {
				waitedFor = `its startup (the seed, ${seed.command})`;
			}
			say(
				`The run (pid ${run.pid}) is still starting; ${name} starts once ${waitedFor} is done.`,
			);
		},
	});
	const { reply, queued } = answer;

	if (!reply) {
		if (answer.runEnded) {
			return alone(
				result(
					"failed",
					`The run (pid ${run.pid}) ended before its startup finished; ${name} was not started.`,
					[`Why it ended: buncargo logs --run=${run.sessionId}`],
				),
			);
		}
		const waitedSeconds = Math.round(answerMs / 1000);
		return alone(
			result(
				"failed",
				`The run (pid ${run.pid}) took the request but did not answer within ${waitedSeconds}s; ${name} may still restart.`,
				[`Check what it did: buncargo logs ${name} -f`],
			),
		);
	}

	const afterStartup = queued ? `, once ${waitedFor} was done` : "";
	const answered: RestartResultJson = typedSwitch(reply, "status", {
		began: ({ reseed }) => {
			const rerun = reseed
				? ` The run reruns the seed (${reseed}) once it is ready: ${name} keeps its data only in memory.`
				: "";
			return {
				...result("restarted", `Restarted ${name}.${rerun}`),
				...(reseed ? { reseed } : {}),
			};
		},
		started: ({ apps }) => {
			const what =
				apps.length === 0
					? `${name} is already starting`
					: `Started ${apps.join(", ")}`;
			return {
				...result(
					"started",
					`${what} in the run (pid ${run.pid})${afterStartup}.`,
				),
				apps: [...apps],
			};
		},
		refused: ({ reason }) => {
			const [first, ...rest] = reason.split("\n");
			return result("refused", `The run did not start ${name}: ${first}`, rest);
		},
		failed: ({ reason }) =>
			result("failed", `${name} could not be restarted: ${reason}`, [
				`Its output: buncargo logs ${name}`,
			]),
		"not-ours": ({ reason }) => {
			if (starting) {
				return result(
					"not-found",
					`No run of ${root} started "${name}": ${reason}.`,
					["`buncargo runs` shows what is active."],
				);
			}
			return result("refused", `The run did not restart ${name}: ${reason}.`);
		},
	});

	return {
		result: queued ? { ...answered, queued } : answered,
		run,
		before,
		requestedAt,
	};
}

/**
 * The run's live entry now, or `undefined` once it has ended. A registry
 * that cannot be read just now says nothing new: the entry as last read.
 */
async function readRun(run: RunEntry): Promise<RunEntry | undefined> {
	return findRunsByRoot(run.root).then(
		(runs) => runs.find((entry) => entry.sessionId === run.sessionId),
		() => run,
	);
}

/**
 * Whether the seed rerun asked for at `since` has ended, from the run's
 * `seed`: one that started before it is the run's earlier seed.
 */
export function seedRerunVerdict(
	seed: RunSeedEntry | undefined,
	since: string,
): "pending" | "succeeded" | "failed" {
	if (!seed || seed.startedAt < since || seed.status === "running") {
		return "pending";
	}
	return seed.status === "failed" ? "failed" : "succeeded";
}

/**
 * `--wait`: the app's row, as `wait --app` reads it, until a process newer
 * than `before` is ready or down; then, when the run reruns the seed after
 * it (`reseed`), that seed's end.
 */
async function waitForApp(
	run: RunEntry,
	name: string,
	options: {
		before: number | undefined;
		reseed: string | undefined;
		requestedAt: string;
		deadline: number;
		pollMs: number;
	},
): Promise<WaitResult> {
	let ended = false;
	let last: RunAppEntry | undefined;
	const pause = (ms: number) => promiseTimeout(ms);

	const verdict = await pollAppReadiness(
		async () => {
			const entry = await readRun(run);
			if (!entry) {
				ended = true;
				return { name, status: "stopped" };
			}
			const row = entry.apps.find((app) => app.name === name);
			// Still the process the request replaces.
			if (row?.pid !== undefined && row.pid === options.before)
				return undefined;
			last = row;
			return row;
		},
		{
			deadline: options.deadline,
			interrupted: () => undefined,
			pause,
			pollMs: options.pollMs,
		},
	);

	const app: WaitResult["app"] = ended
		? "run-ended"
		: typedSwitch(verdict.kind, {
				healthy: () => "ready" as const,
				down: () => (last?.status === "stopped" ? "stopped" : "failed"),
				"timed-out": () => "timed-out" as const,
				interrupted: () => "timed-out" as const,
			});
	if (app !== "ready" || !options.reseed) return { app };

	for (;;) {
		const entry = await readRun(run);
		if (!entry) return { app, seed: "run-ended" };

		const seed = seedRerunVerdict(entry.seed, options.requestedAt);
		if (seed !== "pending") return { app, seed };
		if (Date.now() >= options.deadline) return { app, seed: "timed-out" };
		await pause(options.pollMs);
	}
}

export const restartCommand = defineCommand({
	spec: {
		name: "restart",
		summary: "Restart one app of a running dev, or start one it left out",
		flags: {
			root: {
				kind: "string",
				value: "<path>",
				description: "Checkout whose run to act on (default: this one)",
			},
			run: {
				kind: "string",
				value: "<session>",
				description: "One run session from buncargo runs",
			},
			wait: {
				kind: "boolean",
				description:
					"Return once the app is ready (and a seed rerun after it ended), not when it began",
			},
			timeout: {
				kind: "string",
				value: "<seconds>",
				description: `With --wait: give up after this long; 0 waits forever (default: ${DEFAULT_WAIT_SECONDS})`,
				validate: validateTimeoutSeconds,
			},
			json: { kind: "boolean", description: "One JSON document on stdout" },
		},
		args: [
			{
				name: "<app>",
				description: "An app of the run, or one it left out",
				required: true,
				variadic: true,
			},
		],
		examples: [
			{
				command: "bunx buncargo restart shopify",
				description: "Start a stopped app of this checkout's run again",
			},
			{
				command: "bunx buncargo restart mobile",
				description:
					"Start an app the run left out (not in its --apps or profile)",
			},
			{
				command: "bunx buncargo restart firebase --wait --json",
				description:
					"Return once it is ready again, and its seed rerun has ended",
			},
		],
	},
	exits: {
		[RESTART_EXIT.ok]:
			"the app's process was replaced, or the start of a left-out app began (with --wait: it is ready, and a seed rerun after it succeeded)",
		[RESTART_EXIT.failed]:
			"the replacement failed, the run did not answer or ended before its startup finished, several runs could start a left-out app, or bad arguments",
		[RESTART_EXIT.notFound]:
			"no run of this checkout started the app or can start it",
		[RESTART_EXIT.refused]:
			"refused: the run takes no requests (a script's start()), the app is not its own, or a left-out app needs a service the run did not start, a lease another run holds or a terminal for its preflight",
		[RESTART_EXIT.notReady]:
			"--wait: the app failed or stopped instead of becoming ready, or the run ended first",
		[RESTART_EXIT.timedOut]:
			"--wait: the app (or its seed rerun) was not done within --timeout",
		[RESTART_EXIT.seedFailed]:
			"--wait: the app is ready, but the seed rerun after it failed",
	},
	json: "RestartJson (--json)",
	run: ({ values, positionals }) => {
		if (values.timeout !== undefined && !values.wait) {
			throw argumentsError(["--timeout needs --wait"], "restart");
		}
		return restartApps(
			{
				root: values.root ?? findMonorepoRoot(),
				session: values.run,
				names: positionals,
				json: values.json,
				wait: values.wait
					? Number(values.timeout ?? DEFAULT_WAIT_SECONDS)
					: undefined,
			},
			RESTART_TIMEOUTS,
		);
	},
});
