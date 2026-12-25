/**
 * The watchdog: one detached process per machine that removes container
 * stacks nobody owns any more.
 *
 * It holds no per-project state and no liveness record of its own. Runs claim
 * their containers in `~/.buncargo/runs.json` (see `environment/run-claim.ts`)
 * and the sweep compares that file with the containers each runtime reports;
 * this module only starts the process that does it on a timer.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { isNumber, isString } from "hanzio";
import { pollUntil } from "./deadline";
import { FileLockTimeoutError, withFileLock } from "./file-lock";
import { object, optional } from "./json-shape";
import { inOwnUserScope } from "./process/user-scope";
import { matchesProcessIdentityAsync } from "./process-identity";
import { readJsonDocument } from "./registry-file";
import { getStateDir } from "./state-paths";
import { formatWarn } from "./style";
import { buncargoPackage, buncargoVersion, compareVersions } from "./version";
import {
	getWatchdogLockFile,
	getWatchdogLogFile,
	getWatchdogPidFile,
	getWatchdogSpawnLockFile,
} from "./watchdog-constants";

export { getWatchdogLockFile, getWatchdogLogFile, getWatchdogPidFile };

/** How long an outdated watchdog gets to exit after each signal. */
const WATCHDOG_REPLACE_TIMEOUT_MS = 5000;

/** Past this a starting watchdog moves the log to `watchdog.log.1`. */
const WATCHDOG_LOG_MAX_BYTES = 1024 * 1024;

/**
 * Each watchdog appends rather than truncating, so the log still covers an
 * incident after the next run started a new one.
 */
function capWatchdogLog(logFile: string): void {
	try {
		if (statSync(logFile).size > WATCHDOG_LOG_MAX_BYTES) {
			renameSync(logFile, `${logFile}.1`);
		}
	} catch {
		// No log yet: the runner creates it.
	}
}

/** The running watchdog as its pid file records it. */
export interface WatchdogOwner {
	pid: number;
	processIdentity?: string;
	/** The runner's own buncargo version; absent from a runner too old to record it. */
	version?: string;
}

const isWatchdogOwner = object({
	pid: isNumber,
	processIdentity: optional(isString),
	version: optional(isString),
});

/** The watchdog the pid file names, when that process is still the one recorded. */
export async function readWatchdogOwnerAsync(): Promise<WatchdogOwner | null> {
	const owner = await readJsonDocument(getWatchdogPidFile(), isWatchdogOwner);
	if (!owner) return null;
	return (await matchesProcessIdentityAsync(owner.pid, owner.processIdentity))
		? owner
		: null;
}

/**
 * Whether a running watchdog is older code than this buncargo and should
 * make way for it. Strictly older only, so two current versions never take
 * turns replacing each other; one that recorded no version is older.
 */
export function isOutdatedWatchdog(
	running: Pick<WatchdogOwner, "version">,
	own: string | undefined,
): boolean {
	if (own === undefined) return false;
	if (running.version === undefined) return true;
	return compareVersions(running.version, own) < 0;
}

/**
 * Ask an outdated watchdog to exit. True when it was signalled: never this
 * process, nor a pid whose recorded birth identity is missing or no longer
 * matches, which may be someone else's by now.
 */
async function retireOutdatedWatchdog(
	owner: WatchdogOwner,
	signal: "SIGTERM" | "SIGKILL",
): Promise<boolean> {
	const { pid, processIdentity } = owner;
	if (pid === process.pid || processIdentity === undefined) return false;
	if (!(await matchesProcessIdentityAsync(pid, processIdentity))) return false;

	try {
		process.kill(pid, signal);
		return true;
	} catch {
		// Gone already, or another user's: either way not ours to replace.
		return false;
	}
}

/**
 * Whether no runner holds its lock, waiting up to `timeoutMs` for one to
 * let go. Released at once: the runner about to be spawned takes it.
 */
async function runnerLockFree(timeoutMs: number): Promise<boolean> {
	try {
		await withFileLock(getWatchdogLockFile(), async () => {}, { timeoutMs });
		return true;
	} catch (error) {
		if (error instanceof FileLockTimeoutError) return false;
		throw error;
	}
}

/**
 * Whether the runner `current` names is out of the way, after asking an
 * outdated one to exit. One stuck in a hung synchronous `docker` never handles
 * SIGTERM, so SIGKILL follows. With no `current`, a held lock means a runner is
 * alive whatever the pid file says.
 */
async function runnerOutOfTheWay(
	current: WatchdogOwner | null,
): Promise<boolean> {
	if (!current) return runnerLockFree(0);
	if (!(await retireOutdatedWatchdog(current, "SIGTERM"))) return false;
	if (await runnerLockFree(WATCHDOG_REPLACE_TIMEOUT_MS)) return true;
	if (!(await retireOutdatedWatchdog(current, "SIGKILL"))) return false;
	return runnerLockFree(WATCHDOG_REPLACE_TIMEOUT_MS);
}

/** The runner of this same buncargo: its source from source, its build from a build. */
export function resolveWatchdogRunnerPath(): string {
	const runner = import.meta.url.endsWith(".ts")
		? "src/core/watchdog-runner.ts"
		: "dist/core/watchdog-runner.js";
	const own = buncargoPackage();
	const path = own && join(own.dir, runner);
	if (path && existsSync(path)) return path;

	throw new Error(
		"Watchdog runner not found. Rebuild buncargo so dist/core/watchdog-runner.js is emitted.",
	);
}

/**
 * Start the watchdog unless one is already running, from the state directory
 * so it never holds a checkout open.
 *
 * Spawned through a throwaway intermediate that exits at once, so the runner is
 * reparented. `detached` alone leaves it a child of this process, and an agent
 * harness tearing `buncargo dev` down with `pkill -P` would kill it too.
 */
export async function ensureWatchdog(
	options: { verbose?: boolean } = {},
): Promise<void> {
	const { verbose = true } = options;
	const own = buncargoVersion();

	const running = await readWatchdogOwnerAsync();
	if (running && !isOutdatedWatchdog(running, own)) return;

	await withFileLock(getWatchdogSpawnLockFile(), async () => {
		// Re-checked under the lock: whoever held it before us may have just
		// started the watchdog this call was about to duplicate.
		const current = await readWatchdogOwnerAsync();
		if (current && !isOutdatedWatchdog(current, own)) return;
		// An older runner exits on a signal without the spawn lock this call
		// holds, so waiting for its runner lock cannot deadlock.
		if (!(await runnerOutOfTheWay(current))) return;

		const logFile = getWatchdogLogFile();
		const stateDir = getStateDir();
		mkdirSync(stateDir, { recursive: true });
		capWatchdogLog(logFile);

		// Argv through JSON rather than a shell command line: no quoting rules
		// to get wrong for a checkout path containing a space.
		const bootstrap = `const { spawn } = require("node:child_process"); spawn(${JSON.stringify(
			process.execPath,
		)}, [${JSON.stringify(resolveWatchdogRunnerPath())}], { cwd: ${JSON.stringify(
			stateDir,
		)}, detached: true, stdio: "ignore" }).unref();`;
		// Its own scope on Linux, so restarting the service an agent runs in
		// does not take the watchdog down with that service's cgroup.
		const [command, ...args] = inOwnUserScope(
			[process.execPath, "-e", bootstrap],
			"buncargo watchdog",
		);
		const proc = spawn(command, args, {
			cwd: stateDir,
			detached: true,
			stdio: "ignore",
			env: process.env,
		});

		let spawnError: Error | undefined;
		proc.on("error", (error) => {
			spawnError = error;
		});
		proc.unref();

		const started = await pollUntil(
			async () => {
				if (spawnError) throw spawnError;
				// A retiring runner can still match its pid file after its lock
				// was released. Wait for the replacement to publish its version.
				const owner = await readWatchdogOwnerAsync();
				return owner !== null && !isOutdatedWatchdog(owner, own);
			},
			{ timeoutMs: 2000, intervalMs: 100 },
		);
		if (started) return;

		if (verbose) {
			console.warn(
				formatWarn(
					`Watchdog did not start. Check ${logFile} and rebuild buncargo if dist/core/watchdog-runner.js is missing.`,
				),
			);
		}
	});
}
