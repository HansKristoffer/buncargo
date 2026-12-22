/**
 * The watchdog process: sweep unowned container stacks until there is
 * nothing left to watch.
 *
 * It holds no per-project state. Every tick lists the buncargo containers on
 * each runtime, compares them with the run registry, and tears down what the
 * sweep condemns. The loop itself lives in `watchdog-loop.ts`; this file is
 * only the process around it.
 */

import { appendFileSync, existsSync, unlinkSync } from "node:fs";
import { getErrorMessage, isRecord, promiseTimeout } from "hanzio";
import { orphanVolumeReporter } from "../container-runtime/orphan-report";
import { containerRuntimeCandidates } from "../container-runtime/resolve";
import { sweepOrphanedContainers } from "../container-runtime/sweep";
import { checkoutDeleted, checkoutPresence } from "./checkout-presence";
import { FileLockTimeoutError, withFileLock } from "./file-lock";
import { getTailscaleServePath } from "./hosts/paths";
import { readProxyActivity } from "./hosts/proxy-activity";
import { readAllOffsetClaims } from "./offset-claims";
import {
	matchesProcessIdentity,
	readCurrentProcessIdentityAsync,
} from "./process-identity";
import { readJsonDocumentSync, writeJsonDocumentSync } from "./registry-file";
import { recordEvents, removalActor } from "./removal-log";
import { lastCheckoutCommandAt } from "./run-activity";
import {
	createRunLimiter,
	readConnectionActivity,
	terminateRun,
} from "./run-limits";
import { readAllRuns, runLivenessAsync } from "./run-registry";
import { tailnetDirectoryEnabled, watchdogParent } from "./runtime-flags";
import { getStateDir } from "./state-paths";
import { buncargoVersion } from "./version";
import {
	getWatchdogLockFile,
	getWatchdogLogFile,
	getWatchdogPidFile,
	getWatchdogSpawnLockFile,
	WATCHDOG_POLL_INTERVAL_MS,
} from "./watchdog-constants";
import {
	claimedSincePass,
	exitUnlessClaimed,
	formatWatchdogLine,
	runWatchdogLoop,
} from "./watchdog-loop";

const pidFile = getWatchdogPidFile();
const logFile = getWatchdogLogFile();
const ownerId = crypto.randomUUID();
const version = buncargoVersion();
const reportOrphanVolumes = orphanVolumeReporter({
	log,
	runtimes: containerRuntimeCandidates,
	claims: readAllOffsetClaims,
	now: Date.now,
});
const stopRuns = createRunLimiter({
	readRuns: readAllRuns,
	liveness: (runs) => runLivenessAsync(runs),
	checkoutPresence,
	lastCommandAt: lastCheckoutCommandAt,
	readProxyActivity,
	readConnections: readConnectionActivity,
	stopRun: terminateRun,
	recordStops: (records) => recordEvents(records),
	now: Date.now,
});

function log(message: string): void {
	const line = formatWatchdogLine(
		{ pid: process.pid, version },
		new Date(),
		message,
	);
	console.log(line);
	try {
		appendFileSync(logFile, `${line}\n`);
	} catch {
		// ignore log write failures
	}
}

function cleanup(): void {
	try {
		const owner = readJsonDocumentSync(pidFile, isRecord);
		if (owner?.ownerId === ownerId && owner.pid === process.pid) {
			unlinkSync(pidFile);
		}
	} catch {
		/* Missing or replaced: not ours to remove. */
	}
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
	process.on(signal, () => {
		cleanup();
		process.exit(0);
	});
}

const parent = watchdogParent();

function outlived(): string | undefined {
	if (checkoutDeleted(getStateDir())) return "The state directory is gone";

	if (parent && !matchesProcessIdentity(parent.pid, parent.identity)) {
		return `Process ${parent.pid}, which BUNCARGO_WATCHDOG_PARENT names, has ended`;
	}
	return undefined;
}

function watch(owner: object): Promise<void> {
	// Here, not at startup: it forks `ps`, and a run is waiting for the pid file.
	const actor = removalActor("buncargo watchdog");
	return runWatchdogLoop({
		stopRuns,
		sweep: async () => {
			const result = await sweepOrphanedContainers({ actor });
			await reportOrphanVolumes(result.answered, {
				containers: result.remaining.flatMap((group) => group.containers),
				runs: result.runs,
			});
			return result;
		},
		sweepServeEntries: async () => {
			if (!existsSync(getTailscaleServePath())) {
				return { removed: [], failures: [] };
			}
			const { sweepTailscaleServe, tailscaleServeDeps } =
				await import("./hosts/tailscale-serve");
			return sweepTailscaleServe(tailscaleServeDeps());
		},
		sleep: (ms) => promiseTimeout(ms),
		log,
		intervalMs: WATCHDOG_POLL_INTERVAL_MS,
		outlived,
		exitIfIdle: (pass) =>
			exitUnlessClaimed({
				withSpawnLock: (operation) =>
					withFileLock(getWatchdogSpawnLockFile(), operation),
				removePidFile: cleanup,
				restorePidFile: () => writeJsonDocumentSync(pidFile, owner),
				hasLiveRuns: async () => {
					const runs = await readAllRuns();
					return claimedSincePass(pass, runs, await runLivenessAsync(runs));
				},
			}),
	});
}

// The lock held for the runner's lifetime is the startup claim, and the
// kernel releases it after a crash; a PID file alone cannot provide either.
withFileLock(
	getWatchdogLockFile(),
	async () => {
		const owner = {
			pid: process.pid,
			ownerId,
			processIdentity: await readCurrentProcessIdentityAsync(),
			// What `ensureWatchdog` compares to replace a runner of older code.
			version,
		};
		writeJsonDocumentSync(pidFile, owner);
		log(`Started from ${process.argv[1] ?? "an unknown path"}`);

		const stopDirectory = tailnetDirectoryEnabled()
			? (await import("./tailnet-directory")).serveTailnetDirectory({
					log,
					intervalMs: WATCHDOG_POLL_INTERVAL_MS,
				})
			: () => {};
		try {
			await watch(owner);
		} finally {
			stopDirectory();
			cleanup();
		}
	},
	{ timeoutMs: 0 },
).then(
	// The loop left holding the spawn lock, and only exiting releases it,
	// after the runner lock above.
	() => process.exit(0),
	(error: unknown) => {
		// Losing the race to another runner is the expected outcome of two `dev`
		// runs starting at once, not a failure worth a line in the log.
		if (error instanceof FileLockTimeoutError) return;
		log(`Watchdog failed: ${getErrorMessage(error)}`);
		cleanup();
		process.exitCode = 1;
	},
);
