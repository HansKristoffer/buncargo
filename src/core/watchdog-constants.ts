import { stateFilePath } from "./state-paths";

/** Idle backstop after a clean exit, unless the run chose another. */
export const WATCHDOG_IDLE_TIMEOUT_MS = 3 * 60 * 1000;

export function getWatchdogPidFile(): string {
	return stateFilePath("watchdog.pid");
}

export function getWatchdogLogFile(): string {
	return stateFilePath("watchdog.log");
}

/**
 * The lock a running watchdog holds for its whole life.
 *
 * Held rather than polled, so "is one already running?" is a try-acquire
 * rather than a pid file that a `kill -9` leaves lying. The kernel releases
 * it on death, including a death no handler saw.
 */
export function getWatchdogLockFile(): string {
	return `${getWatchdogPidFile()}.runner`;
}

/**
 * Held by a caller while it starts a watchdog, so only one ever does, and by
 * a runner while it exits (`exitUnlessClaimed`).
 *
 * Distinct from the runner's own lock, and it has to be: the runner holds
 * that one for its whole life, so a spawner cannot keep it across the spawn
 * without deadlocking the process it just started. Without this second file
 * two callers each spawn a runner, and the loser, which exits silently on
 * the lock it cannot get, can instead start *after* the winner has been
 * stopped, and quietly become the watchdog nobody asked for.
 */
export function getWatchdogSpawnLockFile(): string {
	return `${getWatchdogPidFile()}.spawn`;
}

/**
 * How long a crashed run's containers are kept before they are reclaimed.
 *
 * Reached only once the owning process is gone without releasing, so it
 * covers a crash rather than a clean exit. Counted from a `lost` lifecycle's
 * `at`, which the sweep stamps the first time it notices: one write per crash,
 * and none while runs are healthy. Not from `updatedAt`, which a quiet run may
 * not have written for hours.
 */
export const WATCHDOG_OWNER_DEAD_GRACE_MS = 15_000;

/**
 * How often the watchdog sweeps.
 *
 * The shortest window it has to resolve is the crash grace above, so a
 * shorter period buys nothing: a stack removed 30s after its owner died
 * rather than 15s costs nobody anything, and this process runs forever on an
 * otherwise idle machine.
 */
export const WATCHDOG_POLL_INTERVAL_MS = 30_000;

/**
 * How long a checkout must stay deleted, from the watchdog's first sighting
 * to a later pass, before `BUNCARGO_PRUNE_DELETED_CHECKOUTS` removes its
 * volumes, and before the watchdog stops a detached run still serving it.
 */
export const DELETED_CHECKOUT_SETTLE_MS = 10 * 60_000;

/**
 * How long a `dev --detach` run may go with no request through buncargo's
 * proxy, no connection to its apps and no buncargo command in its checkout
 * before the watchdog stops it. `dev --detach --keep` opts out.
 */
export const DETACHED_IDLE_LIMIT_MS = 2 * 60 * 60_000;
