import { appClosure, appDependents } from "../../planning";

/** What ordering reads off an app: a resolved one or one as written. */
interface OrderedApp {
	needsPublicUrls?: boolean;
	startAfter?: readonly string[];
}

/** Each phase's apps by name, in `startAfter` layers. */
interface SpawnOrder {
	/** Must be ready before the `barrierApps` task runs (e.g. `seed.afterApps`). */
	beforeBarrier: string[][];
	/** Spawned, and health-checked, before public tunnels open. */
	beforeTunnels: string[][];
	/** Spawned after tunnels have published their URLs. */
	afterTunnels: string[][];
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
 * one of them. Within each phase, `startAfter` splits the apps into layers: an
 * app's prerequisites are all in earlier ones. A dependency outside the set
 * (not selected, or reused from another run) is already satisfied.
 *
 * Without `startAfter` or `barrierApps`, a phase is one layer.
 */
export function planSpawnOrder(
	apps: Readonly<Record<string, OrderedApp>>,
	defer: boolean,
	barrierApps: readonly string[] = [],
): SpawnOrder {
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
	const barrierRoots = barrierApps.filter((name) => name in apps);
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

	const phase = (includes: (name: string) => boolean) =>
		layers(apps, Object.keys(apps).filter(includes));

	return {
		beforeBarrier: phase((name) => preBarrier.has(name)),
		beforeTunnels: phase((name) => !preBarrier.has(name) && !late.has(name)),
		afterTunnels: phase((name) => late.has(name)),
	};
}

/** Kahn's algorithm over `startAfter`, restricted to `names`. */
function layers(
	apps: Readonly<Record<string, OrderedApp>>,
	names: readonly string[],
): string[][] {
	const remaining = new Set(names);
	const result: string[][] = [];

	while (remaining.size > 0) {
		const ready = [...remaining].filter(
			(name) =>
				!apps[name].startAfter?.some((dependency) => remaining.has(dependency)),
		);

		if (ready.length === 0) {
			// Validation rejects cycles; reaching here means a caller skipped it.
			throw new Error(
				`Circular startAfter dependency among: ${[...remaining].join(", ")}`,
			);
		}

		for (const name of ready) remaining.delete(name);
		result.push(ready);
	}

	return result;
}
