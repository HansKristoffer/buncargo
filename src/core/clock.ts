/**
 * Shared clock and timer seam for deadline loops, registry watches, phase
 * timers and interrupt handlers.
 *
 * Monotonic callers (`deadline`, `timing`, `dev-interrupts`) read
 * {@link MONOTONIC_CLOCK} (`performance.now`); wall-clock callers comparing
 * epoch timestamps (`run-registry-watch`) read {@link WALL_CLOCK} (`Date.now`).
 */

export interface Clock {
	readonly now: () => number;
	/** Call `fire` after `ms` milliseconds; returns a cancel function. */
	setTimer(fire: () => void, ms: number): () => void;
}

function systemSetTimer(fire: () => void, ms: number): () => void {
	const timer = setTimeout(fire, Math.max(0, ms));
	return () => clearTimeout(timer);
}

/** Monotonic clock backed by `performance.now` and `setTimeout`. */
export const MONOTONIC_CLOCK: Clock = {
	now: () => performance.now(),
	setTimer: systemSetTimer,
};

/** Wall clock backed by `Date.now` and `setTimeout`. */
export const WALL_CLOCK: Clock = {
	now: Date.now,
	setTimer: systemSetTimer,
};
