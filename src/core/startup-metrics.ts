import { AsyncLocalStorage } from "node:async_hooks";

/** Numeric diagnostics only: never commands, environment values, or credentials. */
export type StartupMetricObserver = (name: string, amount: number) => void;

const scopedObservers = new AsyncLocalStorage<
	readonly StartupMetricObserver[]
>();

export function recordStartupMetric(name: string, amount = 1): void {
	for (const observer of scopedObservers.getStore() ?? []) {
		observer(name, amount);
	}
}

/**
 * Run `fn` with `observer` receiving every {@link recordStartupMetric} call in
 * this async context, isolated from concurrent sessions in the same process.
 */
export function withStartupMetrics<T>(
	observer: StartupMetricObserver,
	fn: () => T,
): T {
	const current = scopedObservers.getStore();
	if (current?.includes(observer)) return fn();
	return scopedObservers.run(current ? [...current, observer] : [observer], fn);
}
