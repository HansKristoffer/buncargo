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
 * The lock a running watchdog holds for its whole life. The kernel releases it
 * on any death, unlike a pid file, which a `kill -9` leaves lying.
 */
export function getWatchdogLockFile(): string {
	return `${getWatchdogPidFile()}.runner`;
}

/**
 * Held by a caller while it starts a watchdog, so only one ever does, and by
 * a runner while it exits (`exitUnlessClaimed`). Not the runner's own lock:
 * a spawner holding that would deadlock the process it just started.
 */
export function getWatchdogSpawnLockFile(): string {
	return `${getWatchdogPidFile()}.spawn`;
}

/**
 * How long a crashed run's containers are kept before they are reclaimed.
 * Counted from a `lost` lifecycle's `at`, never from `updatedAt`, which a
 * quiet run may not have written for hours.
 */
export const WATCHDOG_OWNER_DEAD_GRACE_MS = 15_000;

/** How often the watchdog sweeps. */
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
