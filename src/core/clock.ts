/**
 * Shared clock and timer seam. Durations and deadlines read
 * {@link MONOTONIC_CLOCK}, which no system time change moves; comparisons with
 * recorded epoch timestamps read {@link WALL_CLOCK}.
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

export const MONOTONIC_CLOCK: Clock = {
	now: () => performance.now(),
	setTimer: systemSetTimer,
};

export const WALL_CLOCK: Clock = {
	now: Date.now,
	setTimer: systemSetTimer,
};
