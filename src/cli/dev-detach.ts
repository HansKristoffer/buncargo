import {
	closeSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
} from "node:fs";
import { basename, join } from "node:path";
import { isBoolean, isOneOf, isRecord, isString } from "hanzio";
import { canonicalCheckoutPath } from "../core/canonical-path";
import {
	arrayOf,
	isFiniteNumber,
	object,
	optional,
	recordOf,
} from "../core/json-shape";
import { logsRoot } from "../core/process/app-logs";
import { isProcessAlive } from "../core/process/lifecycle";
import { inOwnUserScope } from "../core/process/user-scope";
import {
	readJsonDocumentSync,
	writeJsonDocumentSync,
} from "../core/registry-file";
import { formatDuration } from "../core/run-limits";
import {
	type RunAppEntry,
	type RunEntry,
	readAllRuns,
} from "../core/run-registry";
import {
	REGISTRY_FALLBACK_MS,
	runsFile,
	watchRegistryFiles,
} from "../core/run-registry-watch";
import { cliName, DETACHED_ENV, detachedRunEnv } from "../core/runtime-flags";
import {
	formatStartupTiming,
	type PhaseTimer,
	type StartupTiming,
} from "../core/timing";
import { seedWaitVerdict, warmVerdict } from "./commands/wait";
import {
	DETACH_ONLY_FLAGS,
	type DevArgs,
	detachedTiming,
	ignoredFlagWarnings,
} from "./dev-flags";
import type { DetachedResultJson } from "./json-documents";
import * as log from "./log";
import {
	describeAppFailure,
	describeSeedFailure,
	formatRunFailure,
	RUN_FAILURE_CODES,
	type RunFailure,
} from "./run-failure";

/**
 * `buncargo dev --detach`: the run in the background, the terminal back once
 * its apps are up.
 *
 * The run is re-executed in its own session, so neither an agent harness's
 * SIGTERM nor a closed terminal reaches it, and this process waits on the run
 * registry, the same record `wait`, `stop` and BuncargoBar read, until every
 * app has settled.
 */

/**
 * Where a detached run's own output goes, one log per run by its pid so no
 * run renames over a log another run still writes; app output is in its run
 * directory.
 */
export function detachedLogPath(root: string, pid: number): string {
	return join(logsRoot(root), `detached-${pid}.log`);
}

/** A link to the newest run's log, the one path docs and agents can name. */
function newestDetachedLogPath(root: string): string {
	return join(logsRoot(root), "detached.log");
}

/**
 * Point `detached.log` at `logPath`, replacing the link (or an earlier
 * version's file) in one rename. Only a convenience: the parent reads the
 * run's own log.
 */
function linkNewestDetachedLog(root: string, logPath: string): void {
	const link = newestDetachedLogPath(root);
	const staging = `${link}.${process.pid}.tmp`;

	try {
		rmSync(staging, { force: true });
		symlinkSync(basename(logPath), staging);
		renameSync(staging, link);
	} catch {
		rmSync(staging, { force: true });
	}
}

/**
 * What the background run tells the `dev --detach` waiting on it, which would
 * otherwise have to dig the cause out of the log: the setup checks that
 * warned, and each failure, an app that never came up or the error that ended
 * the run. Written by the run, read once by the parent.
 */
export interface DetachedReport {
	setupHints: string[];
	failures: RunFailure[];
	/** Why named URLs fell back to `localhost:port`, which is otherwise silent. */
	hostsWarnings: string[];
	/** Warnings about optional cross-repo links (ambiguity, stale or mismatched pins). */
	linkWarnings?: string[];
	/**
	 * Whether the run's selection has apps to spawn (see {@link settledRun}),
	 * recorded once it has planned: only the run loads the config.
	 */
	expectApps?: boolean;
	/** Port offset allocated for the run once `prepareStartAsync` completed. */
	portOffset?: number;
	/** Configured apps with a devCommand that this run left out. */
	notStarted?: string[];
	/** The `--timing` breakdown, once the run printed it to its log. */
	startup?: StartupTiming;
}

/**
 * One per background run, by its pid: a second `dev --detach` in the same
 * checkout must neither delete nor overwrite the report the first run is
 * still writing.
 */
export function detachedReportPath(root: string, pid: number): string {
	return join(logsRoot(root), `detached-report-${pid}.json`);
}

const REPORT_FILE = /^detached-report-(\d+)\.json$/;
const LOG_FILE = /^detached-(\d+)\.log$/;

/**
 * How long a run's report and log outlive the run: its parent reads both
 * on each change and only after the run has exited.
 */
const DETACHED_FILE_GRACE_MS = 60_000;

function modifiedAt(path: string): number | undefined {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return undefined;
	}
}

function runPid(name: string): number | undefined {
	const pid = Number((REPORT_FILE.exec(name) ?? LOG_FILE.exec(name))?.[1]);
	return pid > 0 ? pid : undefined;
}

/**
 * Drop the reports and logs of runs that exited over a minute ago (`now`):
 * their parents have read them. The newest ended run's log stays, for a look
 * at why the run before this one ended. A pid that is alive keeps its files,
 * even when it is reused.
 */
export function pruneDetachedFiles(root: string, now: number): void {
	let names: string[] = [];
	try {
		names = readdirSync(logsRoot(root));
	} catch {
		return;
	}

	const ended = names.flatMap((name) => {
		const pid = runPid(name);
		const candidate = pid !== undefined && !isProcessAlive(pid);
		const path = join(logsRoot(root), name);
		const modified = candidate ? modifiedAt(path) : undefined;
		return modified === undefined ? [] : [{ name, path, modified }];
	});

	const previousLog = ended
		.filter((file) => LOG_FILE.test(file.name))
		.sort((a, b) => b.modified - a.modified)[0];

	for (const file of ended) {
		const recent = now - file.modified < DETACHED_FILE_GRACE_MS;
		if (recent || file === previousLog) continue;
		rmSync(file.path, { force: true });
	}
}

const isStartupTiming = object({
	totalMs: isFiniteNumber,
	phases: arrayOf(object({ name: isString, durationMs: isFiniteNumber })),
	counters: recordOf(isFiniteNumber),
});

const isRunFailure = object({
	code: optional(isOneOf(RUN_FAILURE_CODES)),
	cause: isString,
	step: optional(isString),
	output: arrayOf(isString),
	hints: arrayOf(isString),
	next: arrayOf(isString),
});

function validateReport(value: unknown): DetachedReport | undefined {
	if (
		!isRecord(value) ||
		!Array.isArray(value.setupHints) ||
		!Array.isArray(value.failures) ||
		!Array.isArray(value.hostsWarnings) ||
		!(value.linkWarnings === undefined || Array.isArray(value.linkWarnings)) ||
		!(value.expectApps === undefined || isBoolean(value.expectApps)) ||
		!(value.portOffset === undefined || isFiniteNumber(value.portOffset)) ||
		!(value.notStarted === undefined || Array.isArray(value.notStarted)) ||
		!(value.startup === undefined || isStartupTiming(value.startup))
	) {
		return undefined;
	}

	// A malformed entry is left out of its list rather than rejecting the report.
	return {
		setupHints: value.setupHints.filter(isString),
		failures: value.failures.filter(isRunFailure),
		hostsWarnings: value.hostsWarnings.filter(isString),
		...(value.linkWarnings !== undefined
			? { linkWarnings: value.linkWarnings.filter(isString) }
			: {}),
		...(value.expectApps !== undefined && { expectApps: value.expectApps }),
		...(value.portOffset !== undefined && { portOffset: value.portOffset }),
		...(value.notStarted !== undefined
			? { notStarted: value.notStarted.filter(isString) }
			: {}),
		...(value.startup !== undefined && { startup: value.startup }),
	};
}

export function readDetachedReport(
	root: string,
	pid: number,
): DetachedReport | undefined {
	return readJsonDocumentSync(detachedReportPath(root, pid), validateReport);
}

/**
 * Update this process's report as the detached run in `root`. Synchronous,
 * so it is on disk before the registry says the app failed, which is what
 * the parent waits for. No lock: the run itself is the one writer, on one
 * thread. A report that cannot be written loses only the explanation.
 */
export function recordDetachedReport(
	root: string,
	update: (report: DetachedReport) => DetachedReport,
): void {
	const current = readDetachedReport(root, process.pid) ?? {
		setupHints: [],
		failures: [],
		hostsWarnings: [],
	};

	try {
		writeJsonDocumentSync(
			detachedReportPath(root, process.pid),
			update(current),
		);
	} catch {
		// The parent falls back to the log.
	}
}

type ReportList = "failures" | "hostsWarnings" | "linkWarnings";

/** Add `items` to one of this run's report lists ({@link recordDetachedReport}). */
export function appendDetachedReport<K extends ReportList>(
	root: string,
	key: K,
	items: NonNullable<DetachedReport[K]>,
): void {
	if (items.length === 0) return;
	recordDetachedReport(root, (report) => ({
		...report,
		[key]: [...(report[key] ?? []), ...items],
	}));
}

/**
 * Argv for the background run: this same invocation without the flags only
 * `dev --detach` reads ({@link DETACH_ONLY_FLAGS}), so a script wrapping
 * `runCli` is re-run the same way `buncargo dev` is. Args after `--` are the
 * attached app's and pass through untouched.
 */
export function detachedArgv(
	argv: readonly string[],
	execPath = process.execPath,
): string[] {
	const args = argv.slice(1);
	const separator = args.indexOf("--");
	const flagsEnd = separator === -1 ? args.length : separator;
	const detachOnly = new Set(DETACH_ONLY_FLAGS);

	return [
		execPath,
		...args.slice(0, flagsEnd).filter((arg) => !detachOnly.has(arg)),
		...args.slice(flagsEnd),
	];
}

/**
 * Every app has settled: up, or down for good. A selection with no app to
 * spawn settles once its services are ready. `expectApps` matters because the
 * run's first claim is written before its apps are, and an empty list is not
 * "done".
 */
export function settledRun(run: RunEntry, expectApps: boolean): boolean {
	if (expectApps) {
		return (
			run.apps.length > 0 && run.apps.every((app) => app.status !== "starting")
		);
	}

	return run.services.every((service) => service.status === "ready");
}

/**
 * How long a settled run's down apps get for their failure reports. An app
 * that crashed while it started reaches the registry as `failed` before the
 * supervisor has reported why, which would print a generic failure with no
 * output. An app that stopped on its own (an `essential: false` one that
 * exited) never gets a report, so the wait is bounded.
 */
const REPORT_GRACE_MS = 2_000;

/** The down apps of a settled run whose failure is not in the report yet. */
export function unreportedApps(
	down: readonly RunAppEntry[],
	report: DetachedReport | undefined,
): string[] {
	return down
		.filter(
			(app) => !report?.failures.some((failure) => failure.step === app.name),
		)
		.map((app) => app.name);
}

/**
 * `dev --detach`'s exit codes: 0 every app up, 1 the run failed or an app did
 * not come up, 2 still starting at the timeout (the run keeps going), as
 * `buncargo wait` exits.
 */
const DETACH_EXIT = { ok: 0, failed: 1, timeout: 2 } as const;

/** How long `dev --detach` waits for apps to settle before exiting 2. */
const DETACH_TIMEOUT_MS = 10 * 60_000;

function readLog(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
}

function tail(path: string, lines = 30): string {
	return readLog(path).trimEnd().split("\n").slice(-lines).join("\n");
}

/** What the wait for a background run ended on. */
type DetachedOutcome = Omit<DetachedResultJson, "version" | "exitCode"> & {
	/** The run exited, with this code. */
	exited?: number;
	/** The run's last output, for a run that exited. */
	output?: string;
	/** Its seed after the apps had yet to end: running, or planned and not begun. */
	seedPending?: boolean;
};

const OUTCOME_EXIT = {
	up: DETACH_EXIT.ok,
	finished: DETACH_EXIT.ok,
	failed: DETACH_EXIT.failed,
	timeout: DETACH_EXIT.timeout,
} as const satisfies Record<DetachedResultJson["outcome"], number>;

/**
 * Start the run in the background, wait for it, and return a
 * {@link DETACH_EXIT} code. A run that finished cleanly with nothing left to
 * run (every selected app already running elsewhere) also exits 0, as
 * attached `dev` does. `json` prints the outcome as one
 * {@link DetachedResultJson} instead of prose.
 */
export async function runDetachedOutcome(input: {
	root: string;
	cwd?: string;
	keep: boolean;
	argv: readonly string[];
	timeoutMs: number;
	timing?: "text" | "json";
	waitSeed?: boolean;
	waitWarmed?: boolean;
}): Promise<{
	exitCode: number;
	document: DetachedResultJson;
	outcome: DetachedOutcome;
}> {
	const outcome = await startAndWait(input);
	const exitCode = OUTCOME_EXIT[outcome.outcome];
	const { exited: _, output: __, seedPending: ___, ...result } = outcome;
	return {
		exitCode,
		outcome,
		document: {
			version: 1,
			exitCode,
			...result,
		} satisfies DetachedResultJson,
	};
}

export async function runDetached(input: {
	root: string;
	/** Working directory for the spawned detached child (default: `process.cwd()`). */
	cwd?: string;
	/** `--keep`: no idle limit. */
	keep: boolean;
	json: boolean;
	/** The `dev --detach` invocation, re-run without the flag ({@link detachedArgv}). */
	argv: readonly string[];
	/** How long apps may take to settle before this exits 2. */
	timeoutMs: number;
	/**
	 * `--timing` (`"text"`), `--timing-json` (`"json"`) or `BUNCARGO_TIMING`:
	 * print the run's breakdown as attached `dev` does. It never changes
	 * when this returns: a run whose seed is still going reports it later.
	 */
	timing?: "text" | "json";
	/** `--wait-seed`: return once the run's `seed.afterApps` seed ended too. */
	waitSeed?: boolean;
	/** `--wait-warmed`: return once every configured `warm` route answers (< 500). */
	waitWarmed?: boolean;
}): Promise<number> {
	const { exitCode, document, outcome } = await runDetachedOutcome(input);

	if (input.json) {
		log.line(JSON.stringify(document, null, 2));
	} else {
		printOutcome(outcome, input.timeoutMs);
		if (outcome.startup && input.timing) {
			const lines = formatStartupTiming(
				outcome.startup,
				input.timing === "json",
			);
			for (const line of lines) log.line(line);
		} else if (input.timing && outcome.seedPending) {
			const bin = cliName();
			log.hint(
				`Startup timing: the run reports it once its seed finishes. \`${bin} dev --detach --wait-seed --timing\` waits for it; \`${bin} wait --seed\` says how long the seed took.`,
			);
		}
	}

	return exitCode;
}

/**
 * `dev --detach` as its flags ask: the warnings for flags it ignores, then
 * {@link runDetached} for the checkout at `root`.
 */
export function detachDev(
	root: string,
	values: DevArgs["values"],
): Promise<number> {
	for (const warning of ignoredFlagWarnings(values)) log.warn(warning);
	return runDetached({
		root,
		keep: values.keep,
		json: values.json,
		argv: process.argv,
		timeoutMs: DETACH_TIMEOUT_MS,
		timing: detachedTiming(values),
		waitSeed: values["wait-seed"],
		waitWarmed: values["wait-warmed"],
	});
}

/**
 * The run's timer, also writing its breakdown into the detached report when
 * it prints it, for the `dev --detach --timing` waiting on the run.
 */
export function reportingDetachedTiming(
	timer: PhaseTimer,
	root: string,
): PhaseTimer {
	return {
		...timer,
		report() {
			timer.report();
			const startup = timer.reported();
			if (startup)
				recordDetachedReport(root, (report) => ({ ...report, startup }));
		},
	};
}

/** Build `DetachedResultJson` fields from a live `RunEntry`. */
export function detachedFieldsFromRun(
	run: RunEntry,
	notStarted: readonly string[] = [],
): Pick<
	DetachedResultJson,
	| "pid"
	| "apps"
	| "services"
	| "profile"
	| "seed"
	| "idleLimitMs"
	| "notStarted"
> {
	return {
		pid: run.pid,
		apps: run.apps.map((app) => ({
			name: app.name,
			status: app.status,
			url: app.openUrl || null,
			loopbackUrl: app.loopbackUrl || null,
		})),
		services: run.services.map((service) => ({
			name: service.name,
			status: service.status,
			url: service.url || null,
			loopbackUrl: service.loopbackUrl || null,
		})),
		...(run.profile !== undefined ? { profile: run.profile } : {}),
		...(run.seed ? { seed: run.seed } : {}),
		idleLimitMs: run.idleLimitMs ?? null,
		notStarted: [...notStarted],
	};
}

/**
 * Check warm-up state across every ready app with a `warm` list:
 * `pending` while any app is still warming, `failed` with structured failures
 * if any route answered >= 500 or failed to warm, `done` otherwise.
 */
export function warmWaitState(run: RunEntry): {
	pending: boolean;
	failures: RunFailure[];
} {
	const failures: RunFailure[] = [];
	let pending = false;
	for (const app of run.apps) {
		if (app.status !== "ready" || !app.warm || app.warm.length === 0) continue;
		const verdict = warmVerdict(app, new Set());
		if (verdict.kind === "pending") {
			pending = true;
		} else if (verdict.kind === "failed") {
			const failedText = verdict.failed.map((step) => step.text).join("; ");
			failures.push({
				code: "APP_FAILED",
				cause: `${app.name} failed to warm: ${failedText}`,
				step: app.name,
				output: verdict.failed.map((step) => step.text),
				hints: [],
				next: [`\`${cliName()} logs ${app.name}\` has its whole output`],
			});
		}
	}
	return { pending, failures };
}

async function startAndWait(input: {
	root: string;
	cwd?: string;
	keep: boolean;
	argv: readonly string[];
	timeoutMs: number;
	timing?: "text" | "json";
	waitSeed?: boolean;
	waitWarmed?: boolean;
}): Promise<DetachedOutcome> {
	const { root, timeoutMs } = input;
	const argv = detachedArgv(input.argv);

	mkdirSync(logsRoot(root), { recursive: true });
	pruneDetachedFiles(root, Date.now());

	// Named by this process until the run has a pid; the rename after the
	// spawn leaves the run's descriptor writing the same file.
	const startingPath = join(
		logsRoot(root),
		`detached-starting-${process.pid}.log`,
	);
	const out = openSync(startingPath, "w");

	let child: Bun.Subprocess;
	try {
		// Its own scope on Linux: the run outlives a restart of the service
		// that started it. The pid stays the run's own, which the wait below
		// matches.
		child = Bun.spawn(inOwnUserScope(argv, `buncargo dev ${root}`), {
			cwd: input.cwd ?? process.cwd(),
			stdio: ["ignore", out, out],
			detached: true,
			env: {
				...process.env,
				[DETACHED_ENV]: detachedRunEnv(input.keep ? "keep" : "idle-limit"),
			},
		});
	} catch (error) {
		rmSync(startingPath, { force: true });
		throw error;
	} finally {
		closeSync(out);
	}

	child.unref();
	const logPath = detachedLogPath(root, child.pid);
	renameSync(startingPath, logPath);
	linkNewestDetachedLog(root, logPath);
	// A report left by an earlier process with this pid would explain this
	// run's failure. Removed before the run has loaded anything to report.
	rmSync(detachedReportPath(root, child.pid), { force: true });

	// Woken when the run rewrites `runs.json` or its report, when it exits,
	// and on a fallback tick for filesystems `fs.watch` cannot see.
	const changes = watchRegistryFiles(
		[
			runsFile(),
			{
				dir: logsRoot(root),
				name: basename(detachedReportPath(root, child.pid)),
			},
		],
		{ fallbackMs: REGISTRY_FALLBACK_MS },
	);
	let exited: number | undefined;
	let settledAt: number | undefined;
	void child.exited.then((code) => {
		exited = code;
		changes.wake();
	});

	const canonicalRoot = canonicalCheckoutPath(root);
	const base = {
		pid: child.pid,
		log: logPath,
		apps: [] as DetachedResultJson["apps"],
		services: [] as DetachedResultJson["services"],
		notStarted: [] as string[],
		idleLimitMs: null,
	};

	/** The outcome, with the warnings the run reported. */
	const outcome = (
		kind: DetachedOutcome["outcome"],
		report: DetachedReport | undefined,
		rest: Pick<DetachedOutcome, "failures"> & Partial<DetachedOutcome>,
	): DetachedOutcome => ({
		...base,
		outcome: kind,
		portOffset: report?.portOffset ?? null,
		notStarted: report?.notStarted ?? [],
		hostsWarnings: report?.hostsWarnings ?? [],
		linkWarnings: report?.linkWarnings ?? [],
		...rest,
	});

	const deadline = Date.now() + timeoutMs;
	try {
		for (;;) {
			// First: an entry can outlive its run, released for the idle hold.
			if (exited !== undefined) {
				const report = readDetachedReport(root, child.pid);
				// The cause last, where `| tail` reads it.
				const failure = report?.failures.at(-1);
				if (exited === 0) {
					// If the child exited 0 because every selected app was already
					// running in another live supervisor of this checkout, report
					// that live run's pid, apps, services, profile and seed.
					const liveRuns = (await readAllRuns().catch(() => [])).filter(
						(entry) =>
							entry.lifecycle.state === "live" &&
							canonicalCheckoutPath(entry.root) === canonicalRoot &&
							isProcessAlive(entry.pid),
					);
					const liveRun =
						liveRuns.findLast((entry) =>
							entry.apps.some((app) => app.pid !== undefined),
						) ?? liveRuns.at(-1);
					if (liveRun) {
						return outcome("finished", report, {
							...detachedFieldsFromRun(liveRun, report?.notStarted ?? []),
							failures: [],
							...startupOf(report),
							exited,
							output: tail(logPath),
						});
					}
				}
				return outcome(exited === 0 ? "finished" : "failed", report, {
					failures: exited === 0 || !failure ? [] : [failure],
					...startupOf(report),
					exited,
					output: tail(logPath),
				});
			}

			// The child is our own direct process and still running (`exited === undefined`),
			// so matching its pid + live lifecycle avoids forking `ps` on every tick.
			const run = (await readAllRuns().catch(() => [])).find(
				(entry) =>
					entry.pid === child.pid &&
					entry.lifecycle.state === "live" &&
					canonicalCheckoutPath(entry.root) === canonicalRoot,
			);
			const report = readDetachedReport(root, child.pid);
			const expectApps = report?.expectApps;
			const settled =
				run !== undefined &&
				expectApps !== undefined &&
				settledRun(run, expectApps);
			const down = (run?.apps ?? []).filter(
				(app) => app.status === "failed" || app.status === "stopped",
			);

			if (settled) settledAt ??= Date.now();
			else settledAt = undefined;

			const awaitingReport =
				settledAt !== undefined &&
				unreportedApps(down, report).length > 0 &&
				Date.now() - settledAt < REPORT_GRACE_MS;
			// The run's `seed.afterApps` seed: `--wait-seed` waits for it, and
			// nothing else does.
			const seed = run ? seedWaitVerdict(run) : undefined;
			const awaitingSeed =
				input.waitSeed === true && down.length === 0 && seed === "pending";
			const seedFailed = input.waitSeed === true && seed === "failed";
			const warmState =
				input.waitWarmed === true &&
				run &&
				settled &&
				down.length === 0 &&
				!awaitingSeed &&
				!seedFailed
					? warmWaitState(run)
					: { pending: false, failures: [] };
			const awaitingWarm = warmState.pending;
			const warmFailed = warmState.failures.length > 0;
			// The breakdown comes once the run is ready, seed included. Wait for
			// it only with no seed pending, no app down and time left, so asking
			// for timing never changes when this returns or turns `up` into a
			// timeout.
			const remaining = deadline - Date.now();
			const awaitingTiming =
				input.timing !== undefined &&
				down.length === 0 &&
				seed !== "pending" &&
				report?.startup === undefined &&
				remaining > 0;
			const apps = (run?.apps ?? []).map((app) => ({
				name: app.name,
				status: app.status,
				url: app.openUrl || null,
				loopbackUrl: app.loopbackUrl || null,
			}));
			const services = (run?.services ?? []).map((service) => ({
				name: service.name,
				status: service.status,
				url: service.url || null,
				loopbackUrl: service.loopbackUrl || null,
			}));
			const profileField =
				run?.profile !== undefined ? { profile: run.profile } : {};
			const seedFields = {
				...(run ? seedOf(run) : {}),
				...(seed === "pending" ? { seedPending: true } : {}),
			};

			if (
				run &&
				settled &&
				!awaitingReport &&
				!awaitingSeed &&
				!awaitingWarm &&
				!awaitingTiming
			) {
				const failures = down.map(
					(app) =>
						report?.failures.find((failure) => failure.step === app.name) ??
						describeAppFailure({
							app: app.name,
							reason: app.status,
							tail: [],
							setupHints: report?.setupHints ?? [],
						}),
				);
				if (seedFailed && run.seed) {
					const cause = `The seed failed: \`${run.seed.command}\`. The apps keep running.`;
					failures.push(
						describeSeedFailure(
							cause,
							[],
							[],
							[`\`${cliName()} logs seed\` has its whole output`],
						),
					);
				}
				if (warmFailed) {
					failures.push(...warmState.failures);
				}
				return outcome(
					down.length === 0 && !seedFailed && !warmFailed ? "up" : "failed",
					report,
					{
						apps,
						services,
						...profileField,
						// What the run recorded: Tailscale mode records no limit, whatever
						// `--keep` said.
						idleLimitMs: run.idleLimitMs ?? null,
						failures,
						...seedFields,
						...startupOf(report),
					},
				);
			}

			if (remaining <= 0) {
				return outcome("timeout", report, {
					apps,
					services,
					...profileField,
					failures: [],
					...seedFields,
				});
			}

			// The report grace ends without a write: wake for it too.
			const graceEnds =
				awaitingReport && settledAt !== undefined
					? settledAt + REPORT_GRACE_MS
					: Number.POSITIVE_INFINITY;
			await changes.next(Math.min(deadline, graceEnds));
		}
	} finally {
		changes.close();
	}
}

function seedOf(run: RunEntry): Pick<DetachedResultJson, "seed"> {
	return run.seed ? { seed: run.seed } : {};
}

function startupOf(
	report: DetachedReport | undefined,
): Pick<DetachedResultJson, "startup"> {
	return report?.startup ? { startup: report.startup } : {};
}

/** Print a failure block, past Bun's buffer: the parent exits right after. */
function printFailure(failure: RunFailure): void {
	const { message, hints } = formatRunFailure(failure);
	log.errorNow(message, hints);
}

function printOutcome(outcome: DetachedOutcome, timeoutMs: number): void {
	const { pid, log: logPath } = outcome;

	if (outcome.exited !== undefined) {
		if (outcome.output && !outcome.failures.length) log.line(outcome.output);

		if (outcome.outcome === "finished") {
			log.success("The run had nothing to keep running in the background.");
			return;
		}

		const [failure] = outcome.failures;
		if (!failure) {
			log.errorNow(
				`The run exited with code ${outcome.exited} before its apps came up.`,
				[`Full output: ${logPath}`],
			);
			return;
		}

		log.line(
			`  The run exited with code ${outcome.exited} before its apps came up. Full output: ${logPath}`,
		);
		printFailure(failure);
		return;
	}

	if (outcome.outcome === "timeout") {
		const seconds = Math.round(timeoutMs / 1000);
		const appsUp =
			outcome.apps.length > 0 &&
			outcome.apps.every((app) => app.status !== "starting");
		log.error(
			appsUp && outcome.seedPending
				? `The seed is still running after ${seconds}s; the run keeps going (pid ${pid}).`
				: `Apps still starting after ${seconds}s; the run keeps going (pid ${pid}).`,
		);
		log.hint(`Follow it: ${cliName()} logs -f · output: ${logPath}`);
		return;
	}

	for (const app of outcome.apps) {
		const url = app.url ? `  ${app.url}` : "";
		log.line(`  ${app.name}: ${app.status}${url}`);
	}
	log.line(`  pid ${pid} · output: ${logPath}`);
	for (const warning of outcome.hostsWarnings) log.warn(warning);
	for (const warning of outcome.linkWarnings) log.warn(warning);

	if (outcome.outcome === "up") {
		const bin = cliName();
		const idleLimit = outcome.idleLimitMs;
		log.success(
			idleLimit === null
				? `Running in the background until you stop it with \`${bin} stop\`.`
				: `Running in the background; it stops after ${formatDuration(idleLimit)} with no request or buncargo command (\`dev --detach --keep\` keeps it). Stop it now with \`${bin} stop\`.`,
		);
		return;
	}

	const down = outcome.apps.filter(
		(app) => app.status === "failed" || app.status === "stopped",
	);
	const downNames = down.map((app) => app.name).join(", ");
	log.line(`  ${downNames} did not come up; the other apps keep running.`);
	for (const failure of outcome.failures) printFailure(failure);
}
