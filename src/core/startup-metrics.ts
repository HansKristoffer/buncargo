import { AsyncLocalStorage } from "node:async_hooks";

/** Numeric diagnostics only: never commands, environment values, or credentials. */
export type StartupMetricObserver = (name: string, amount: number) => void;

const scopedObservers = new AsyncLocalStorage<
	readonly StartupMetricObserver[]
>();
const globalObservers = new Set<StartupMetricObserver>();

export function recordStartupMetric(name: string, amount = 1): void {
	const scoped = scopedObservers.getStore();
	if (scoped) {
		for (const observer of scoped) observer(name, amount);
	}
	for (const observer of globalObservers) {
		if (scoped?.includes(observer)) continue;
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

/** Subscribe outside a {@link withStartupMetrics} scope; returns unsubscribe. */
export function observeStartupMetrics(
	observer: StartupMetricObserver,
): () => void {
	globalObservers.add(observer);

	return () => {
		globalObservers.delete(observer);
	};
}
