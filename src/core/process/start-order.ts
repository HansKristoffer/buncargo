import { appClosure, appDependents } from "../../planning";

/** What ordering reads off an app: a resolved one or one as written. */
interface OrderedApp {
	needsPublicUrls?: boolean;
	startAfter?: readonly string[];
}

interface SpawnOrder<TApp extends OrderedApp> {
	/** Layers that must be ready before the `barrierApps` task runs (e.g. `seed.afterApps`). */
	beforeBarrier: Record<string, TApp>[];
	/** Layers spawned, and health-checked, before public tunnels open. */
	beforeTunnels: Record<string, TApp>[];
	/** Layers spawned after tunnels have published their URLs. */
	afterTunnels: Record<string, TApp>[];
}

/**
 * The order apps are spawned in.
 *
 * When `barrierApps` is given (e.g. `seed.afterApps` with `beforeApps !== false`),
 * those apps and their transitive `startAfter` prerequisites form `beforeBarrier`
 * so the caller can run the barrier task before remaining apps start.
 *
 * Two phases around the tunnel barrier: with `defer`, apps with
 * `needsPublicUrls` wait for tunnels, and so does anything that starts after
 * one of them. Within each phase, `startAfter` splits the apps into layers;
 * each layer spawns only once every earlier layer is healthy. A dependency
 * outside the set (not selected, or reused from another run) is already
 * satisfied.
 *
 * Without `startAfter` or `barrierApps`, a phase is one layer.
 */
export function planSpawnOrder<TApp extends OrderedApp>(
	apps: Record<string, TApp>,
	defer: boolean,
	barrierApps?: readonly string[],
): SpawnOrder<TApp> {
	// Late: the `needsPublicUrls` apps, and anything that starts after one,
	// transitively.
	const late = defer
		? appDependents(
				apps,
				(app) => app.needsPublicUrls === true,
				(app) => app.startAfter,
			)
		: new Set<string>();

	// Barrier prerequisites: every named barrier app in `apps` plus anything
	// they `startAfter` (transitively), so the barrier never waits on an app
	// sitting in a later phase. Lateness passes to dependents, so a late
	// prerequisite makes its barrier app late too.
	const barrierRoots = (barrierApps ?? []).filter((name) => name in apps);
	for (const name of barrierRoots) {
		if (late.has(name)) {
			// Validation rejects this; reaching here means a caller skipped it.
			throw new Error(
				`Barrier app "${name}" waits for public URLs (needsPublicUrls) and cannot run before wave 1`,
			);
		}
	}
	const preBarrier = new Set(
		appClosure(apps, barrierRoots, (app) =>
			app.startAfter?.filter((dependency) => dependency in apps),
		),
	);

	const pick = (predicate: (name: string) => boolean): Record<string, TApp> =>
		Object.fromEntries(
			Object.entries(apps).filter(([name]) => predicate(name)),
		);

	return {
		beforeBarrier: layers(pick((name) => preBarrier.has(name))),
		beforeTunnels: layers(
			pick((name) => !preBarrier.has(name) && !late.has(name)),
		),
		afterTunnels: layers(pick((name) => late.has(name))),
	};
}

/** Kahn's algorithm over `startAfter`, restricted to the apps given. */
function layers<TApp extends OrderedApp>(
	apps: Record<string, TApp>,
): Record<string, TApp>[] {
	const remaining = new Map(Object.entries(apps));
	const result: Record<string, TApp>[] = [];

	while (remaining.size > 0) {
		const ready = [...remaining].filter(([, app]) =>
			(app.startAfter ?? []).every((dependency) => !remaining.has(dependency)),
		);

		if (ready.length === 0) {
			// Validation rejects cycles; reaching here means a caller skipped it.
			throw new Error(
				`Circular startAfter dependency among: ${[...remaining.keys()].join(", ")}`,
			);
		}

		for (const [name] of ready) remaining.delete(name);
		result.push(Object.fromEntries(ready));
	}

	return result;
}

/** Dependency graph for one phase of apps (`beforeBarrier`, `beforeTunnels`, `afterTunnels`). */
export interface PhaseDag<TApp extends OrderedApp> {
	readonly apps: Record<string, TApp>;
	readonly names: readonly string[];
	/** In-phase `startAfter` prerequisites of each app. */
	readonly deps: ReadonlyMap<string, readonly string[]>;
	/** In-phase apps that directly `startAfter` each app. */
	readonly dependents: ReadonlyMap<string, readonly string[]>;
}

/** Flatten a phase's layers back into one app record, preserving declaration order. */
export function mergePhaseLayers<TApp extends OrderedApp>(
	phaseLayers: readonly Record<string, TApp>[],
): Record<string, TApp> {
	const merged: Record<string, TApp> = {};
	for (const layer of phaseLayers) {
		Object.assign(merged, layer);
	}
	return merged;
}

/**
 * Build the in-phase `startAfter` DAG so each app spawns as soon as its own
 * prerequisites are ready rather than waiting for unrelated peers in an
 * earlier topological layer.
 */
export function planPhaseDag<TApp extends OrderedApp>(
	apps: Record<string, TApp>,
): PhaseDag<TApp> {
	// Validates acyclicity using the same Kahn check as `layers`.
	layers(apps);

	const names = Object.keys(apps);
	const inPhase = new Set(names);
	const deps = new Map<string, string[]>();
	const dependents = new Map<string, string[]>();

	for (const name of names) {
		deps.set(name, []);
		dependents.set(name, []);
	}

	for (const [name, app] of Object.entries(apps)) {
		const localDeps = [
			...new Set((app.startAfter ?? []).filter((dep) => inPhase.has(dep))),
		];
		deps.set(name, localDeps);
		for (const dep of localDeps) {
			dependents.get(dep)?.push(name);
		}
	}

	return { apps, names, deps, dependents };
}

/** Transitive in-phase dependents of `failedApp` that must not spawn. */
export function transitiveDependents<TApp extends OrderedApp>(
	dag: PhaseDag<TApp>,
	failedApp: string,
): Set<string> {
	const blocked = new Set<string>();
	const queue = [...(dag.dependents.get(failedApp) ?? [])];
	while (queue.length > 0) {
		const current = queue.shift();
		if (current === undefined || blocked.has(current)) continue;
		blocked.add(current);
		for (const next of dag.dependents.get(current) ?? []) {
			if (!blocked.has(next)) queue.push(next);
		}
	}
	return blocked;
}
