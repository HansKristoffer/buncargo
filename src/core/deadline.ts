import { type Clock, MONOTONIC_CLOCK } from "./clock";
import { CancelledError, type TaggedError } from "./errors";

export class DeadlineExceededError extends Error implements TaggedError {
	readonly _tag = "DeadlineExceeded";
	readonly timeout = true as const;
}

/** Delay in milliseconds to wait after 0-based retry `attempt`. */
export type Backoff = (attempt: number) => number;

/** Constant retry interval. */
export function fixedBackoff(ms: number): Backoff {
	return () => ms;
}

/**
 * Exponential backoff starting at `initialMs` and capping the base delay at
 * `maxMs`. With `jitter: "equal"`, each step multiplies the capped base by
 * `[1, 2)` so contending callers spread out without dropping below `base`.
 */
export function exponentialBackoff(options: {
	initialMs: number;
	maxMs: number;
	jitter?: "none" | "equal";
}): Backoff {
	const maxMs = Math.max(options.initialMs, options.maxMs);
	const jitter = options.jitter ?? "none";
	return (attempt) => {
		const base = Math.min(maxMs, options.initialMs * 2 ** attempt);
		return jitter === "equal" ? base * (1 + Math.random()) : base;
	};
}

const abortCleanups = new WeakMap<AbortSignal, Set<Promise<unknown>>>();

/** Executors acknowledge cancellation only after their owned process has exited. */
export function registerAbortCleanup(
	signal: AbortSignal,
	cleanup: Promise<unknown>,
): void {
	let pending = abortCleanups.get(signal);
	if (!pending) {
		pending = new Set();
		abortCleanups.set(signal, pending);
	}

	pending.add(cleanup);
	void cleanup.finally(() => pending.delete(cleanup)).catch(() => {});
}

async function finishAbortCleanup(signal: AbortSignal): Promise<void> {
	// Let every listener in this abort dispatch register its bounded cleanup.
	await Promise.resolve();

	const pending = abortCleanups.get(signal);
	if (pending?.size) await Promise.allSettled([...pending]);
}

/** Monotonic elapsed-time budgets shared by probes and child processes. */
export function remainingTime(deadline: number): number {
	return Math.max(0, deadline - performance.now());
}

export function abortError(signal?: AbortSignal): Error {
	return signal?.reason instanceof Error
		? signal.reason
		: new CancelledError("Operation cancelled", { cause: signal?.reason });
}

/** Stops awaiting even callbacks which do not cooperate with cancellation. */
export function withSignal<T>(
	operation: Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	if (signal.aborted) {
		void operation.catch(() => {});
		return finishAbortCleanup(signal).then(() => {
			throw abortError(signal);
		});
	}

	return new Promise<T>((resolve, reject) => {
		const onAbort = () => {
			signal.removeEventListener("abort", onAbort);
			void finishAbortCleanup(signal).then(() => reject(abortError(signal)));
		};
		signal.addEventListener("abort", onAbort, { once: true });

		operation
			.then(
				(value) => {
					if (!signal.aborted) resolve(value);
				},
				(error) => {
					if (!signal.aborted) reject(error);
				},
			)
			.finally(() => signal.removeEventListener("abort", onAbort));
	});
}

export async function withDeadline<T>(
	operation: (signal: AbortSignal) => Promise<T>,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<T> {
	const controller = new AbortController();
	const cancel = () => {
		controller.abort(abortError(signal));
		if (signal) {
			registerAbortCleanup(signal, finishAbortCleanup(controller.signal));
		}
	};

	if (signal?.aborted) cancel();
	else signal?.addEventListener("abort", cancel, { once: true });

	const timer = setTimeout(
		() =>
			controller.abort(
				new DeadlineExceededError(`Operation timed out after ${timeoutMs}ms`),
			),
		Math.max(0, timeoutMs),
	);

	try {
		controller.signal.throwIfAborted();
		return await withSignal(
			Promise.resolve().then(() => operation(controller.signal)),
			controller.signal,
		);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", cancel);
	}
}

/** Sleep for `ms` on `clock`, rejecting immediately if `signal` aborts. */
export function sleepWith(
	clock: Clock,
	ms: number,
	signal?: AbortSignal,
): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(abortError(signal));

		const onAbort = () => {
			cancelTimer();
			reject(abortError(signal));
		};
		const cancelTimer = clock.setTimer(
			() => {
				signal?.removeEventListener("abort", onAbort);
				resolve();
			},
			Math.max(0, ms),
		);

		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export function abortableSleep(
	ms: number,
	signal?: AbortSignal,
): Promise<void> {
	return sleepWith(MONOTONIC_CLOCK, ms, signal);
}

/**
 * {@link pollUntil} driven by an explicit {@link Clock}, accepting either a
 * fixed millisecond interval or a {@link Backoff} policy.
 */
export async function pollWith<T>(
	clock: Clock,
	check: () => T | undefined | false | Promise<T | undefined | false>,
	options: {
		timeoutMs: number;
		intervalMs: number | Backoff;
		signal?: AbortSignal;
	},
): Promise<T | undefined> {
	const delayFor =
		typeof options.intervalMs === "number"
			? fixedBackoff(options.intervalMs)
			: options.intervalMs;
	const deadline = clock.now() + options.timeoutMs;
	for (let attempt = 0; ; attempt++) {
		options.signal?.throwIfAborted();
		const value = await check();
		if (value !== undefined && value !== false) return value;
		const left = Math.max(0, deadline - clock.now());
		if (left <= 0) return undefined;
		await sleepWith(clock, Math.min(delayFor(attempt), left), options.signal);
	}
}

/**
 * Call `check` on `intervalMs` (a fixed delay or {@link Backoff} policy) until
 * it returns something other than `undefined` or `false`, and resolve with
 * that; `undefined` once `timeoutMs` has passed. An aborted `signal` rejects.
 * The one deadline loop: a caller that needs to poll writes its condition, not
 * the loop.
 */
export function pollUntil<T>(
	check: () => T | undefined | false | Promise<T | undefined | false>,
	options: {
		timeoutMs: number;
		intervalMs: number | Backoff;
		signal?: AbortSignal;
	},
): Promise<T | undefined> {
	return pollWith(MONOTONIC_CLOCK, check, options);
}
