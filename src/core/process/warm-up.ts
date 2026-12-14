import { anySignal, getErrorMessage, startTimer } from "hanzio";
import type { AppWarmPath } from "../../types";
import { withSignal } from "../deadline";

/** Extract the pathname string from a `warm` entry. */
export function warmPathOf(entry: AppWarmPath): string {
	return typeof entry === "string" ? entry : entry.path;
}

/** Partition `warm` entries into immediate and after-seed buckets using `defaultTiming`. */
export function normalizeWarmEntries(
	entries: readonly AppWarmPath[],
	defaultTiming: "immediate" | "after-seed",
): { immediate: string[]; afterSeed: string[] } {
	const immediate: string[] = [];
	const afterSeed: string[] = [];
	for (const entry of entries) {
		const path = warmPathOf(entry);
		const timing =
			typeof entry === "string"
				? defaultTiming
				: (entry.timing ?? defaultTiming);
		if (timing === "immediate") immediate.push(path);
		else afterSeed.push(path);
	}
	return { immediate, afterSeed };
}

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
 * another, and report each answer as one of its steps. When `after` is
 * supplied, waits for it to resolve before issuing the first request
 * (returning quietly if `after` rejects or `signal` aborts). Never throws: a
 * path that fails or answers 5xx is a failed step, and the app goes on. Stops,
 * reporting nothing more, once `current()` says this process is no longer the
 * app's (a restart warms the next one) or `signal` ends.
 */
export async function warmUp(input: {
	origin: string;
	paths: readonly string[];
	signal: AbortSignal;
	current: () => boolean;
	report: (text: string, failed: boolean) => void;
	/** Wait for this promise to resolve before starting the first request. */
	after?: Promise<unknown>;
	/** Optional gate (such as a check slot) held across the warm requests. */
	gate?: <T>(work: () => Promise<T>) => Promise<T>;
	/** Called after each path warms without a 5xx response. */
	onWarmed?: (path: string, requestedAt: number) => void;
}): Promise<void> {
	if (input.after) {
		try {
			await withSignal(input.after, input.signal);
		} catch {
			return;
		}
	}
	if (input.signal.aborted || !input.current()) return;

	const runPaths = async (): Promise<void> => {
		for (const path of input.paths) {
			if (input.signal.aborted || !input.current()) return;
			const requestedAt = Date.now();
			const elapsed = startTimer();
			const took = () => `${(elapsed() / 1000).toFixed(1)}s`;
			try {
				const response = await fetch(`${input.origin}${path}`, {
					// A redirect (to a sign-in page) is an answer: the page compiled.
					redirect: "manual",
					signal: anySignal(
						input.signal,
						AbortSignal.timeout(WARM_REQUEST_TIMEOUT_MS),
					),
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
					input.onWarmed?.(path, requestedAt);
				}
			} catch (error) {
				if (input.signal.aborted || !input.current()) return;
				input.report(
					`warming ${path} failed after ${took()}: ${getErrorMessage(error)}`,
					true,
				);
			}
		}
	};

	if (input.gate) {
		try {
			await input.gate(runPaths);
		} catch {
			// Aborted while waiting on the gate (run stopped or app restarted).
		}
		return;
	}
	await runPaths();
}
