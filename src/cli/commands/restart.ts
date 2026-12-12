import { typedSwitch } from "hanzio";
import { findMonorepoRoot } from "../../core/ports";
import { DEFAULT_STOP_GRACE_MS } from "../../core/process/terminate";
import {
	findRunsByRoot,
	type RunAppEntry,
	type RunEntry,
	type RunSeedEntry,
} from "../../core/run-registry";
import {
	type CheckoutRunsWatch,
	REGISTRY_FALLBACK_MS,
	watchCheckoutRuns,
} from "../../core/run-registry-watch";
import { cliName } from "../../core/runtime-flags";
import { defineCommand } from "../command-spec";
import { runsThatCanStart } from "../dev-late-start";
import { argumentsError } from "../errors";
import type {
	RestartJson,
	RestartResultJson,
	RestartStepJson,
} from "../json-documents";
import * as log from "../log";
import {
	awaitRestartReply,
	awaitRestartTaken,
	requestRestart,
	withdrawRestartRequest,
} from "../restart-requests";
import {
	DEFAULT_WAIT_SECONDS,
	healthVerdict,
	milestoneKey,
	pollRuns,
	validateTimeoutSeconds,
	waitDeadline,
	warmVerdict,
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

interface RestartTimeouts {
	/** How long the run has to take the request (watched via `fs.watch`). */
	takenMs: number;
	/** How long it then has to answer, on top of the app's stop grace. */
	answerMs: number;
	/**
	 * How long `--wait` goes without reading the run registry when it has
	 * not changed: it reads on each rewrite (`fs.watch`), and this notices a
	 * run that died without writing.
	 */
	fallbackMs: number;
}

const RESTART_TIMEOUTS: RestartTimeouts = {
	takenMs: 5_000,
	answerMs: 10_000,
	fallbackMs: REGISTRY_FALLBACK_MS,
};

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

	const { app, seed, warmed } = result.wait;
	if (app === "timed-out" || seed === "timed-out" || warmed === "timed-out") {
		return RESTART_EXIT.timedOut;
	}
	if (
		app !== "ready" ||
		seed === "run-ended" ||
		warmed === "failed" ||
		warmed === "down" ||
		warmed === "run-ended"
	) {
		return RESTART_EXIT.notReady;
	}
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
export async function restartAppsInRun(
	input: {
		root: string;
		session: string | undefined;
		names: readonly string[];
		json: boolean;
		wait: number | undefined;
		warmed?: boolean;
		runs?: readonly RunEntry[];
	},
	timeouts: RestartTimeouts = RESTART_TIMEOUTS,
): Promise<{
	exitCode: number;
	results: RestartResultJson[];
	deadline: number;
}> {
	const runs = (input.runs ?? (await findRunsByRoot(input.root))).filter(
		(run) => !input.session || run.sessionId === input.session,
	);
	const say = input.json ? () => {} : log.info;
	// Each step as `--wait` sees it; beside a JSON document, on stderr.
	const step = input.json
		? (line: string) => console.error(line)
		: (line: string) => log.line(line);

	// One budget from the first request through queued starts and any final
	// readiness check for apps already running in the supervisor.
	const deadline =
		input.wait === undefined
			? Number.POSITIVE_INFINITY
			: waitDeadline(input.wait);
	const runOne = async (name: string): Promise<RestartResultJson> => {
		const asked = await restartApp(runs, input.root, name, {
			...timeouts,
			deadline,
			say,
		});
		let result = asked.result;
		if (!input.json) printResult(result);

		const answered = OUTCOME_EXIT[result.outcome] === RESTART_EXIT.ok;
		const waits = answered && !result.wait && input.wait !== undefined;
		const hadUrl = Boolean(result.url || result.urls);
		if (waits && asked.run) {
			const wait = await waitForApp(asked.run, name, {
				before: asked.before,
				reseed: result.reseed,
				warmed: input.warmed === true,
				requestedAt: asked.requestedAt,
				deadline,
				fallbackMs: timeouts.fallbackMs,
				onStep: (seen) => step(formatStep(name, seen)),
			});
			if (wait) result = { ...result, wait };
			if (wait?.app === "ready" && (!result.url || !result.loopbackUrl)) {
				const liveRun = await readRun(asked.run);
				const liveRow = liveRun?.apps.find((app) => app.name === name);
				if (liveRow?.openUrl && !result.url) {
					result = { ...result, url: liveRow.openUrl };
				}
				if (liveRow?.loopbackUrl && !result.loopbackUrl) {
					result = { ...result, loopbackUrl: liveRow.loopbackUrl };
				}
			}
		}
		if (!input.json && input.wait !== undefined) {
			printWait(name, result, input.wait, !hadUrl);
		}
		return result;
	};

	const results = await Promise.all(input.names.map(runOne));
	const failed = results.find(
		(result) => restartExit(result) !== RESTART_EXIT.ok,
	);
	const exitCode = failed ? restartExit(failed) : RESTART_EXIT.ok;
	return { exitCode, results, deadline };
}

export async function restartApps(
	input: {
		root: string;
		session: string | undefined;
		names: readonly string[];
		json: boolean;
		wait: number | undefined;
		warmed?: boolean;
	},
	timeouts: RestartTimeouts,
): Promise<number> {
	const { exitCode, results } = await restartAppsInRun(input, timeouts);
	if (input.json) {
		const document: RestartJson = { version: 1, exitCode, results };
		log.line(JSON.stringify(document, null, 2));
	}
	return exitCode;
}

function printResult(result: RestartResultJson): void {
	if (OUTCOME_EXIT[result.outcome] === RESTART_EXIT.ok) {
		log.success(result.message);
		printUrls(result);
	} else {
		log.error(result.message);
	}
	for (const hint of result.hints) log.hint(hint);
}

function printUrls(result: RestartResultJson): void {
	if (result.urls) {
		const entries = Object.entries(result.urls);
		const width = Math.max(...entries.map(([appName]) => appName.length));
		for (const [appName, url] of entries) {
			log.line(`     ${appName.padEnd(width)}  ${url}`);
		}
		return;
	}
	if (result.url) {
		log.line(`     ${result.url}`);
	}
}

function printWait(
	name: string,
	result: RestartResultJson,
	seconds: number,
	showUrl: boolean,
): void {
	const wait = result.wait;
	if (!wait) return;

	const within = `within ${seconds}s (--timeout)`;
	const at = (kind: RestartStepJson["step"]) => {
		const seen = wait.steps?.find((entry) => entry.step === kind);
		return seen ? ` (${formatElapsed(seen.elapsedMs)})` : "";
	};
	const appLine = typedSwitch(wait.app, {
		ready: () => `${name} is ready${at("ready")}.`,
		failed: () => `${name} failed instead of becoming ready.`,
		stopped: () => `${name} stopped instead of becoming ready.`,
		"run-ended": () => `The run ended before ${name} was ready.`,
		"timed-out": () => `${name} was not ready ${within}.`,
	});
	const bin = cliName();
	if (wait.app === "ready") {
		log.success(appLine);
		if (showUrl && result.url) log.line(`     ${result.url}`);
	} else {
		log.error(appLine);
		log.hint(`Its output: ${bin} logs ${name}`);
	}

	if (wait.seed) {
		const seed = result.reseed ?? "the seed";
		const seedLine = typedSwitch(wait.seed, {
			succeeded: () => `The seed rerun (${seed}) finished${at("seed-ended")}.`,
			failed: () => `The seed rerun (${seed}) failed${at("seed-ended")}.`,
			"run-ended": () =>
				`The run ended before the seed rerun (${seed}) finished.`,
			"timed-out": () => `The seed rerun (${seed}) had not finished ${within}.`,
		});
		if (wait.seed === "succeeded") log.success(seedLine);
		else {
			log.error(seedLine);
			log.hint(`Its output: ${bin} logs seed`);
		}
	}

	if (wait.warmed) {
		const warmLine = typedSwitch(wait.warmed, {
			warmed: () => `${name} is warmed${at("warmed")}.`,
			"no-warm": () => `${name} has no warm list; ready.`,
			failed: () => `${name} failed to warm.`,
			down: () => `${name} went down before warming finished.`,
			"run-ended": () => `The run ended before ${name} finished warming.`,
			"timed-out": () => `${name} did not finish warming ${within}.`,
		});
		if (wait.warmed === "warmed") log.success(warmLine);
		else if (wait.warmed === "no-warm") log.info(warmLine);
		else {
			log.error(warmLine);
			log.hint(`Its output: ${bin} logs ${name}`);
		}
	}
}

/** `+12.3s`: how long after the request. */
export function formatElapsed(ms: number): string {
	return `+${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

/**
 * One live step line. `ready` and `seed-ended` are not printed as they
 * happen: the verdict lines say them, with their time.
 */
function formatStep(name: string, seen: RestartStepJson): string {
	const failed = seen.failed ? "failed: " : "";
	const what =
		seen.step === "milestone" ? `${name}: ${failed}${seen.text}` : seen.text;
	return `   ${what} (${formatElapsed(seen.elapsedMs)})`;
}

/** What one request came to, and what `--wait` needs to follow it. */
interface Asked {
	result: RestartResultJson;
	/** The run as it stood before the request, including its previous seed. */
	run?: RunEntry;
	/** The app's pid before the request: `--wait` reads only a newer process. */
	before?: number;
	requestedAt: string;
}

async function restartApp(
	runs: readonly RunEntry[],
	root: string,
	name: string,
	timeouts: RestartTimeouts & {
		/** When `--wait` gives up, queued or not; `Infinity` without it. */
		deadline: number;
		say: (line: string) => void;
	},
): Promise<Asked> {
	const { say } = timeouts;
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
	const bin = cliName();
	const spawning = runsThatCanStart(runs);
	if (!running && !listing && spawning.length > 1) {
		return alone(
			result(
				"failed",
				`${name} is not running, and ${spawning.length} runs of ${root} could start it.`,
				[`Pass --run=<session> (from \`${bin} runs\`).`],
			),
		);
	}

	const run = running ?? listing ?? spawning[0];
	if (!run) {
		return alone(
			result("not-found", `No run of ${root} started "${name}".`, [
				`\`${bin} runs\` shows what is active.`,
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
				`${which} (pid ${run.pid}) takes no restart requests: it is a script's \`start()\`, not \`${bin} dev\`. Nothing was ${done}.`,
				[
					`Restart it from that script, or stop it (\`${bin} stop ${name}\`) and start it with \`${bin} dev\`.`,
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
		queuedUntil: timeouts.deadline,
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
		if (answer.ended === "timed-out") {
			return alone({
				...result(
					"started",
					`The run (pid ${run.pid}) is still starting; ${name} starts once ${waitedFor} is done.`,
				),
				queued,
				wait: { app: "timed-out" },
			});
		}
		if (answer.ended === "run-ended") {
			return alone(
				result(
					"failed",
					`The run (pid ${run.pid}) ended before its startup finished; ${name} was not started.`,
					[`Why it ended: ${bin} logs --run=${run.sessionId}`],
				),
			);
		}
		const waitedSeconds = Math.round(answerMs / 1000);
		return alone(
			result(
				"failed",
				`The run (pid ${run.pid}) took the request but did not answer within ${waitedSeconds}s; ${name} may still restart.`,
				[`Check what it did: ${bin} logs ${name} -f`],
			),
		);
	}

	const afterStartup = queued ? `, once ${waitedFor} was done` : "";
	const latestRun =
		reply.status === "began" || reply.status === "started"
			? ((await readRun(run)) ?? run)
			: run;
	const answered: RestartResultJson = typedSwitch(reply, "status", {
		began: ({ reseed }) => {
			const rerun = reseed
				? ` The run runs the seed (${reseed}) once it is ready.`
				: "";
			return {
				...result("restarted", `Restarted ${name}.${rerun}`),
				...appUrlFields(latestRun, name, [name]),
				...(reseed ? { reseed } : {}),
			};
		},
		started: ({ apps }) => {
			const what =
				apps.length === 0
					? `${name} is already starting`
					: `Started ${apps.join(", ")}`;
			const urlApps = apps.length > 0 ? apps : [name];
			return {
				...result(
					"started",
					`${what} in the run (pid ${run.pid})${afterStartup}.`,
				),
				apps: [...apps],
				...appUrlFields(latestRun, name, urlApps),
			};
		},
		refused: ({ reason }) => {
			const [first, ...rest] = reason.split("\n");
			return result("refused", `The run did not start ${name}: ${first}`, rest);
		},
		failed: ({ reason }) =>
			result("failed", `${name} could not be restarted: ${reason}`, [
				`Its output: ${bin} logs ${name}`,
			]),
		"not-ours": ({ reason }) => {
			if (starting) {
				return result(
					"not-found",
					`No run of ${root} started "${name}": ${reason}.`,
					[`\`${bin} runs\` shows what is active.`],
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
 * URL fields from the run registry's `openUrl` (the single URL every reader
 * agrees on). `urls` is included only when it adds info beyond `url` (e.g.
 * multiple started apps or a dependency app with a URL).
 */
function appUrlFields(
	run: RunEntry,
	requested: string,
	appNames: readonly string[],
): Pick<RestartResultJson, "url" | "loopbackUrl" | "urls" | "loopbackUrls"> {
	const entries: [string, string][] = [];
	const loopbackEntries: [string, string][] = [];
	for (const appName of appNames) {
		const row = run.apps.find((app) => app.name === appName);
		if (row?.openUrl) entries.push([appName, row.openUrl]);
		if (row?.loopbackUrl) loopbackEntries.push([appName, row.loopbackUrl]);
	}
	const requestedRow = run.apps.find((app) => app.name === requested);
	const requestedUrl =
		entries.find(([appName]) => appName === requested)?.[1] ??
		requestedRow?.openUrl;
	const requestedLoopback =
		loopbackEntries.find(([appName]) => appName === requested)?.[1] ??
		requestedRow?.loopbackUrl;
	const hasExtra = entries.some(([appName]) => appName !== requested);
	const hasExtraLoopback = loopbackEntries.some(
		([appName]) => appName !== requested,
	);
	return {
		...(requestedUrl ? { url: requestedUrl } : {}),
		...(requestedLoopback ? { loopbackUrl: requestedLoopback } : {}),
		...(hasExtra ? { urls: Object.fromEntries(entries) } : {}),
		...(hasExtraLoopback
			? { loopbackUrls: Object.fromEntries(loopbackEntries) }
			: {}),
	};
}

/**
 * The run's live entry now, or `undefined` once it has ended. A registry
 * that cannot be read just now says nothing new: the entry as last read.
 */
async function readRun(
	run: RunEntry,
	runs?: CheckoutRunsWatch,
): Promise<RunEntry | undefined> {
	return (runs ? runs.read() : findRunsByRoot(run.root)).then(
		(entries) => entries.find((entry) => entry.sessionId === run.sessionId),
		() => run,
	);
}

/**
 * Whether the seed that follows `app`'s restart asked for at `since` has
 * ended, from the run's `seed`: one that started before it is an earlier
 * seed, and a rerun after other apps' restarts is not this one's. The run's
 * own seed starting after it (the restart came before the app's first
 * readiness) covers it.
 */
export function seedRerunVerdict(
	seed: RunSeedEntry | undefined,
	since: string,
	app: string,
): "pending" | "succeeded" | "failed" {
	if (!followsRestart(seed, since, app) || seed.status === "running") {
		return "pending";
	}
	return seed.status === "failed" ? "failed" : "succeeded";
}

/** Whether `seed` is the one that follows `app`'s restart asked for at `since`. */
function followsRestart(
	seed: RunSeedEntry | undefined,
	since: string,
	app: string,
): seed is RunSeedEntry {
	if (!seed || seed.startedAt < since) return false;
	return !seed.rerunAfter || seed.rerunAfter.includes(app);
}

/**
 * The app's row once it describes what the request started, else
 * `undefined`. The `restarting` mark and the new pid are queued registry
 * patches that can land after the answer: until then the row is the process
 * the request replaces (`before`), or, without a pid, how an earlier attempt
 * ended, so a row without one counts only once it was seen coming up.
 */
export function rowAfterRequest(
	row: RunAppEntry | undefined,
	seen: { before: number | undefined; comingUp: boolean },
): RunAppEntry | undefined {
	if (row?.status === "starting") seen.comingUp = true;
	const newer = row?.pid !== undefined && row.pid !== seen.before;
	const unspawned = row?.pid === undefined && seen.comingUp;
	return newer || unspawned ? row : undefined;
}

/**
 * `--wait`: the app's row, as `wait --app` reads it, until a process newer
 * than `before` is ready or down; then, when the run reruns the seed after
 * it (`reseed`), that seed's end. `undefined` for a reactive task, which
 * has no row and no readiness. Each step it sees on the way (the new
 * process, its `milestones`, the seed rerun starting) goes to `onStep` as
 * it is seen; `ready` and `seed-ended` only into the result's `steps`.
 */
async function waitForApp(
	run: RunEntry,
	name: string,
	options: {
		before: number | undefined;
		reseed: string | undefined;
		warmed: boolean;
		requestedAt: string;
		deadline: number;
		fallbackMs: number;
		onStep: (step: RestartStepJson) => void;
	},
): Promise<WaitResult | undefined> {
	const runs = watchCheckoutRuns(run.root, { fallbackMs: options.fallbackMs });
	try {
		const first = await readRun(run, runs);
		const isTask = first && !first.apps.some((app) => app.name === name);
		if (isTask) return undefined;

		const steps = new RestartSteps(name, options);
		const finish = (wait: Omit<WaitResult, "steps">): WaitResult =>
			steps.all.length > 0 ? { ...wait, steps: steps.all } : wait;
		const read = () => readRun(run, runs);
		const until = { deadline: options.deadline, next: runs.next };

		const seen = { before: options.before, comingUp: false };
		const polledApp = await pollRuns(
			read,
			(entry): WaitResult["app"] | undefined => {
				if (!entry) return "run-ended";
				const row = rowAfterRequest(
					entry.apps.find((app) => app.name === name),
					seen,
				);
				if (row) steps.sawRow(row);
				return healthVerdict(row);
			},
			until,
		);
		const app = polledApp.kind === "settled" ? polledApp.value : "timed-out";
		if (app === "ready") steps.add("ready", `${name} is ready`, true);
		if (app !== "ready" || (!options.reseed && !options.warmed)) {
			return finish({ app });
		}

		let seed: WaitResult["seed"];
		if (options.reseed) {
			const polledSeed = await pollRuns(
				read,
				(entry) => {
					if (!entry) return "run-ended";
					// A seed already present before the request can share its
					// millisecond. Its completion belongs to the previous start.
					if (entry.seed && entry.seed.startedAt === run.seed?.startedAt)
						return;
					const verdict = seedRerunVerdict(
						entry.seed,
						options.requestedAt,
						name,
					);
					steps.sawSeed(entry.seed, verdict);
					return verdict === "pending" ? undefined : verdict;
				},
				until,
			);
			seed = polledSeed.kind === "settled" ? polledSeed.value : "timed-out";
		}

		let warmed: WaitResult["warmed"];
		if (options.warmed && (seed === undefined || seed === "succeeded")) {
			const seenWarm = new Set<string>();
			const polledWarm = await pollRuns(
				read,
				(entry): NonNullable<WaitResult["warmed"]> | undefined => {
					if (!entry) return "run-ended";
					const row = rowAfterRequest(
						entry.apps.find((item) => item.name === name),
						seen,
					);
					if (row) steps.sawRow(row);
					const verdict = warmVerdict(row, seenWarm);
					return verdict.kind === "pending" ? undefined : verdict.kind;
				},
				until,
			);
			warmed = polledWarm.kind === "settled" ? polledWarm.value : "timed-out";
			if (warmed === "warmed") steps.add("warmed", `${name} is warmed`, true);
		}

		return finish({
			app,
			...(seed !== undefined ? { seed } : {}),
			...(warmed !== undefined ? { warmed } : {}),
		});
	} finally {
		runs.close();
	}
}

/**
 * The steps `--wait` has seen of one restart, each once: the new process,
 * its milestones as the run recorded them (timed by their `at`), and the
 * seed rerun's start and end (by its own `startedAt` and duration).
 */
class RestartSteps {
	readonly all: RestartStepJson[] = [];
	private readonly requestedMs: number;
	private spawned = false;
	private readonly milestones = new Set<string>();
	private seedStarted = false;

	constructor(
		private readonly name: string,
		private readonly options: {
			requestedAt: string;
			reseed: string | undefined;
			onStep: (step: RestartStepJson) => void;
		},
	) {
		this.requestedMs = Date.parse(options.requestedAt);
	}

	add(
		step: RestartStepJson["step"],
		text: string,
		quiet = false,
		atMs = Date.now(),
		failed = false,
	): void {
		const seen: RestartStepJson = {
			step,
			text,
			elapsedMs: Math.max(0, atMs - this.requestedMs),
			...(failed ? { failed: true } : {}),
		};
		this.all.push(seen);
		if (!quiet) this.options.onStep(seen);
	}

	sawRow(row: RunAppEntry): void {
		if (!this.spawned && row.pid !== undefined) {
			this.spawned = true;
			this.add("spawned", `${this.name} started (pid ${row.pid})`);
		}
		for (const milestone of row.milestones ?? []) {
			const key = milestoneKey(milestone);
			if (this.milestones.has(key)) continue;
			this.milestones.add(key);
			// Timed when the run saw the line, not when this poll saw the row.
			const at = Date.parse(milestone.at);
			this.add(
				"milestone",
				milestone.text,
				false,
				Number.isNaN(at) ? undefined : at,
				milestone.failed === true,
			);
		}
	}

	sawSeed(
		seed: RunSeedEntry | undefined,
		verdict: ReturnType<typeof seedRerunVerdict>,
	): void {
		const reseed = this.options.reseed ?? "the seed";
		if (!followsRestart(seed, this.options.requestedAt, this.name)) return;

		const startedMs = Date.parse(seed.startedAt);
		if (!this.seedStarted) {
			this.seedStarted = true;
			this.add(
				"seed-started",
				`The seed rerun (${reseed}) started`,
				false,
				Number.isNaN(startedMs) ? undefined : startedMs,
			);
		}
		if (verdict === "pending") return;
		const endedMs =
			seed.durationMs !== undefined && !Number.isNaN(startedMs)
				? startedMs + seed.durationMs
				: undefined;
		this.add(
			"seed-ended",
			`The seed rerun (${reseed}) ${verdict}`,
			true,
			endedMs,
		);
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
			warmed: {
				kind: "boolean",
				description:
					"With --wait: also wait until every path in the app's warm list has compiled",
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
		if (values.warmed && !values.wait) {
			throw argumentsError(["--warmed needs --wait"], "restart");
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
				warmed: values.warmed,
			},
			RESTART_TIMEOUTS,
		);
	},
});
