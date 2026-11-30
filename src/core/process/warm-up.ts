import { anySignal, getErrorMessage, startTimer } from "hanzio";

/**
 * How long one warm-up request may take: a first `next dev` compile of a
 * large app runs past a minute on a busy machine.
 */
const WARM_REQUEST_TIMEOUT_MS = 180_000;

/** The loopback address an app bound to `host` answers on. */
export function loopbackFor(host: string | undefined): string {
	return host === "::1" || host === "[::1]" ? "[::1]" : "127.0.0.1";
}

/**
 * `warm`: request each path of an app that just became ready, one after
 * another, and report each answer as one of its steps. Never throws: a path
 * that fails or answers 5xx is a failed step, and the app goes on. Stops,
 * reporting nothing more, once `current()` says this process is no longer
 * the app's (a restart warms the next one) or `signal` ends.
 */
export async function warmUp(input: {
	origin: string;
	paths: readonly string[];
	signal: AbortSignal;
	current: () => boolean;
	report: (text: string, failed: boolean) => void;
	timeoutMs?: number;
}): Promise<void> {
	const timeoutMs = input.timeoutMs ?? WARM_REQUEST_TIMEOUT_MS;
	for (const path of input.paths) {
		if (input.signal.aborted || !input.current()) return;
		const elapsed = startTimer();
		const took = () => `${(elapsed() / 1000).toFixed(1)}s`;
		try {
			const response = await fetch(`${input.origin}${path}`, {
				// A redirect (to a sign-in page) is an answer: the page compiled.
				redirect: "manual",
				signal: anySignal(input.signal, AbortSignal.timeout(timeoutMs)),
			});
			await response.arrayBuffer();
			if (input.signal.aborted || !input.current()) return;
			if (response.status >= 500) {
				input.report(
					`warming ${path} answered ${response.status} after ${took()}`,
					true,
				);
			} else {
				input.report(`warmed ${path} in ${took()}`, false);
			}
		} catch (error) {
			if (input.signal.aborted || !input.current()) return;
			input.report(
				`warming ${path} failed after ${took()}: ${getErrorMessage(error)}`,
				true,
			);
		}
	}
}
