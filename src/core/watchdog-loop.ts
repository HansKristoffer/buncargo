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
	 * Why the watchdog has outlived what it was started for, or undefined
	 * while it has not: its state directory confirmed gone (a test's
	 * temporary HOME, whose registry can name nothing any more), or the test
	 * run it may not outlive ended. It stops rather than sweep on what an
	 * empty registry says.
	 */
	outlived?: () => string | undefined;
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
 * account for: one live now, or a session the pass never saw. A run that
 * claimed after the pass read the registry and has since released or crashed
 * is no longer live, but its containers are still there for the next pass.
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
 * keep holding that lock: the runner releases its own lock and exits, and
 * only then can a caller of `ensureWatchdog` start the next one.
 *
 * A run claims and then calls `ensureWatchdog`, which spawns nothing while it
 * sees this runner's pid file or lock. Exiting on the pass's registry read
 * would leave a run that claimed after that read with no watchdog: it finds
 * this one still up, and this one then leaves. Here the pid file goes first
 * and the registry is read again after it, so a claim either shows in that
 * read or comes from a caller that will find no pid file, wait for this lock,
 * and spawn once this process is gone.
 *
 * The runner never takes this lock at start, only here, so it cannot
 * deadlock with a spawner: one that holds it only try-acquires the runner's
 * lock and polls for the pid file. A registry that cannot be read keeps the
 * runner watching.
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
 * One line of `watchdog.log`, saying which watchdog wrote it.
 *
 * Every line, not only the first: one watchdog sweeps for every checkout on
 * the machine, whichever buncargo started it, and a line read on its own has
 * to say that a 12.4.0 runner from another worktree did this.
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
	if (result.containers === 0) return true;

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
 *
 * Separate from the runner, which starts a process as a side effect of being
 * imported, so the loop can be tested on its own.
 *
 * A pass that throws is logged and retried, never fatal. The usual causes (a
 * registry caught mid-write, a lock another process holds a moment too long,
 * a daemon restarting) clear up by themselves, and a watchdog that exited on
 * them would leave nothing sweeping until the next buncargo command.
 *
 * A failure is logged once ({@link failureLog}), so one stack that cannot come
 * down does not write the same line every pass for as long as the machine is
 * up.
 */
export async function runWatchdogLoop(deps: WatchdogLoopDeps): Promise<void> {
	const reportStops = failureLog(deps.log);
	const reportServe = failureLog(deps.log);
	const reportSweep = failureLog(deps.log);
	const reportPass = failureLog(deps.log);

	while (true) {
		const outlived = deps.outlived?.();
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
