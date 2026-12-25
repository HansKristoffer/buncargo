import { AsyncLocalStorage } from "node:async_hooks";

// Scoped, not memoized per process: a `dev` process lives for hours and must
// read the machine as it is now.

const scope = new AsyncLocalStorage<Map<string, unknown>>();

/** Run `fn` with one answer per {@link sharedRead} key for everything it calls. */
export function shareReads<T>(fn: () => Promise<T>): Promise<T> {
	return scope.run(new Map(), fn);
}

/**
 * `read()`'s answer, read once per key inside {@link shareReads}. A promise is
 * stored as it is, so concurrent callers share one read too.
 */
export function sharedRead<T>(key: string, read: () => T): T {
	const memo = scope.getStore();
	if (!memo) return read();

	if (memo.has(key)) return memo.get(key) as T;
	const value = read();
	memo.set(key, value);
	return value;
}
