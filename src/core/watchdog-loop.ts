import { getErrorMessage } from "hanzio";
import { foreignStackOf } from "../container-runtime/foreign-stack";
import type { SweepResult, SweptStack } from "../container-runtime/sweep";
import type { RunLimitPass } from "./run-limits";
import type { RunEntry } from "./run-registry";

export interface WatchdogLoopDeps {
	/**
	 * Stop the detached runs past their idle limit or serving a deleted
	 * checkout (`run-limits.ts`), before the sweep. Reports rather than throws.
	 */
	stopRuns: () => Promise<RunLimitPass>;
	sweep: () => Promise<SweepResult>;
	/**
	 * Take out the Tailscale Serve entries of runs that have ended, before the
	 * containers. Reports rather than throws.
	 */
	sweepServeEntries: () => Promise<{ removed: string[]; failures: string[] }>;
	sleep: (ms: number) => Promise<void>;
	log: (message: string) => void;
	intervalMs: number;
	/**
	 * Asked with a pass that found nothing to watch: `true` to exit, `false`
	 * when a run has claimed since that pass read the registry. See
	 * {@link exitUnlessClaimed}.
	 */
	exitIfIdle: (pass: SweepResult) => Promise<boolean>;
	/**
	 * Why the watchdog has outlived what it was started for, or undefined while
	 * it has not. It stops then: a registry that is gone names no stack, and a
	 * sweep would take every real one for unowned.
	 */
	outlived: () => string | undefined;
}

export interface WatchdogExitDeps {
	/** Run `operation` holding the spawn lock (`getWatchdogSpawnLockFile`). */
	withSpawnLock: (operation: () => Promise<void>) => Promise<void>;
	removePidFile: () => void;
	restorePidFile: () => void;
	/** Whether the registry, read now, holds a run to stay for: {@link claimedSincePass}. */
	hasLiveRuns: () => Promise<boolean>;
}

/**
 * Whether a registry read after an idle pass holds a run that pass did not
 * account for: one live now, or a session the pass never saw, whose containers
 * need sweeping even if it has already ended.
 */
export function claimedSincePass(
	pass: Pick<SweepResult, "runs">,
	fresh: readonly RunEntry[],
	alive: (run: RunEntry) => boolean,
): boolean {
	const seen = new Set(pass.runs.map((run) => run.sessionId));
	return fresh.some((run) => alive(run) || !seen.has(run.sessionId));
}

/**
 * Decide under the spawn lock whether the runner may exit and, when it may,
 * keep holding that lock until the process is gone.
 *
 * A run claims and then calls `ensureWatchdog`, which spawns nothing while it
 * sees this runner. So the pid file goes first and the registry is read again
 * after it: a claim either shows in that read, or its caller finds no pid file,
 * waits for this lock and spawns the next runner. The runner never takes this
 * lock at start, so it cannot deadlock with a spawner. A registry that cannot
 * be read keeps the runner watching.
 */
export function exitUnlessClaimed(deps: WatchdogExitDeps): Promise<boolean> {
	return new Promise((resolve, reject) => {
		deps
			.withSpawnLock(async () => {
				deps.removePidFile();

				const claimed = await deps.hasLiveRuns().catch(() => true);
				if (claimed) {
					deps.restorePidFile();
					return;
				}

				resolve(true);
				// Held until the process exits.
				await new Promise<never>(() => {});
			})
			.then(() => resolve(false), reject);
	});
}

/**
 * One line of `watchdog.log`. Each names its watchdog: one sweeps for every
 * checkout on the machine, whichever buncargo started it.
 */
export function formatWatchdogLine(
	self: { pid: number; version?: string },
	at: Date,
	message: string,
): string {
	return `[watchdog ${self.version ?? "unknown version"} pid ${self.pid}] ${at.toISOString()} ${message}`;
}

/**
 * A removal, with the run it was decided against: "Removed demo's
 * containers (/repo, docker): owner gone for 16s; its run: session s1, pid
 * 4242, worktree feature, branch feature/login".
 */
export function describeSwept(stack: SweptStack): string {
	const what = stack.volumes
		? `volumes ${stack.volumes.join(", ")}`
		: "containers";
	const owner = stack.owner
		? [
				`session ${stack.owner.sessionId}`,
				`pid ${stack.owner.pid}`,
				...(stack.owner.worktree ? [`worktree ${stack.owner.worktree}`] : []),
				...(stack.owner.branch ? [`branch ${stack.owner.branch}`] : []),
			].join(", ")
		: "none on record";
	return `Removed ${stack.projectName}'s ${what} (${stack.root}, ${stack.runtime}): ${stack.reason}; its run: ${owner}`;
}

/**
 * Nothing of this user's is left: no live run, no recorded integration stack,
 * and no container outside the stacks this user's state does not name.
 * Another user's stacks on a shared daemon are not a reason to stay up for as
 * long as they exist.
 */
export function watchesNothing(result: SweepResult): boolean {
	if (result.liveRuns > 0 || result.pendingStacks > 0) return false;
	return result.remaining.every(
		(group) => foreignStackOf(result, group) !== undefined,
	);
}

/** Log each failure when it first appears, not on every pass it is still there. */
function failureLog(log: (message: string) => void) {
	let reported = new Set<string>();
	return (failures: readonly string[]) => {
		for (const failure of failures) {
			if (!reported.has(failure)) log(failure);
		}
		reported = new Set(failures);
	};
}

/**
 * The watchdog's loop: sweep, report, wait, until nothing is left to watch.
 * A pass that throws is logged and retried: exiting would leave nothing
 * sweeping until the next buncargo command.
 */
export async function runWatchdogLoop(deps: WatchdogLoopDeps): Promise<void> {
	const reportStops = failureLog(deps.log);
	const reportServe = failureLog(deps.log);
	const reportSweep = failureLog(deps.log);
	const reportPass = failureLog(deps.log);

	while (true) {
		const outlived = deps.outlived();
		if (outlived) {
			deps.log(`${outlived}; exiting`);
			return;
		}

		try {
			const runs = await deps.stopRuns();
			for (const line of runs.stopped) deps.log(line);
			reportStops(runs.failures);

			const serve = await deps.sweepServeEntries();
			for (const line of serve.removed) deps.log(line);
			reportServe(serve.failures);

			const result = await deps.sweep();
			reportPass([]);
			for (const stack of result.swept) deps.log(describeSwept(stack));
			reportSweep(
				result.failed.map(
					({ projectName, error }) =>
						`Could not remove ${projectName}: ${error}`,
				),
			);

			if (watchesNothing(result)) {
				if (await deps.exitIfIdle(result)) {
					deps.log("Nothing left to watch; exiting");
					return;
				}
				deps.log("A run claimed while exiting; still watching");
			}
		} catch (error) {
			const message = getErrorMessage(error);
			reportPass([`Sweep failed, retrying next pass: ${message}`]);
		}

		await deps.sleep(deps.intervalMs);
	}
}
