import { plural } from "../style";

export interface ThrottledFailureLog {
	/** Log this failure unless one was already logged inside the interval. */
	report: (message: string) => void;
	/** Note a success, so the next failure is reported immediately. */
	reset: () => void;
}

/**
 * Bound how fast a persistent failure can fill the service log. By time, not by
 * repeated text: a message that names hostnames changes with every route.
 */
export function createThrottledFailureLog(deps: {
	log: (message: string) => void;
	now: () => number;
	/** Minimum gap between two lines, whatever the cause. */
	intervalMs: number;
}): ThrottledFailureLog {
	const { intervalMs } = deps;
	let lastLoggedAt: number | undefined;
	let suppressed = 0;

	return {
		report(message: string) {
			const now = deps.now();

			if (lastLoggedAt !== undefined && now - lastLoggedAt < intervalMs) {
				suppressed += 1;

				return;
			}

			const suffix =
				suppressed > 0
					? ` (${plural(suppressed, "further failure")} suppressed)`
					: "";

			deps.log(`${message}${suffix}`);
			lastLoggedAt = now;
			suppressed = 0;
		},
		reset() {
			lastLoggedAt = undefined;
			suppressed = 0;
		},
	};
}
