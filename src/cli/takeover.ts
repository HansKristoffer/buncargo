import type { ContainerRuntimeAdapter } from "../container-runtime/types";
import {
	createPortOwnerSnapshotAsync,
	killPortOwnerFoundBy,
} from "../core/process";
import { stopWorker } from "../core/process/worker-ownership";
import { confirm } from "../core/prompt";
import { joinColoredNames } from "../core/style";
import type { ResolvedApp } from "../types";
import * as log from "./log";

// Taking over apps another `buncargo dev` is already serving, so a second run
// in a new terminal need not send the developer hunting for the first one.
// Reuse stays the default: taking over stops somebody's running servers, so it
// happens only on an explicit `y` or `--takeover`.

/**
 * The apps a `dev` run moves here from another run: every one (`--takeover`),
 * or those a prompt or the unhealthy-app rule accepted. One value for every
 * reader: `--takeover` alone would ask again at the lease of an accepted app.
 */
export type TakeoverDecision = "all" | ReadonlySet<string>;

/** Whether `app` is to be moved here from the run that has it. */
export function takesOver(decision: TakeoverDecision, app: string): boolean {
	return decision === "all" || decision.has(app);
}

/**
 * Whether to ask about taking over the selected apps when every one already
 * runs elsewhere. Not when this run has work of its own (tunnels, sharing),
 * or inherited public URLs: those tunnels end with the run it would stop.
 */
export function shouldOfferTakeover(input: {
	decision: TakeoverDecision;
	nothingToSpawn: boolean;
	candidates: number;
	pendingTunnels: boolean;
	inheritsPublicUrls: boolean;
	sharing: boolean;
}): boolean {
	const ownWork = input.pendingTunnels || input.sharing;
	return (
		input.decision !== "all" &&
		input.nothingToSpawn &&
		input.candidates > 0 &&
		!ownWork &&
		!input.inheritsPublicUrls
	);
}

/**
 * Reused apps this run could actually serve itself.
 *
 * An app without a `devCommand` is not something buncargo spawns, so stopping
 * whatever answers on its port would leave it down rather than move it here.
 */
export function takeoverCandidates(
	reusedApps: Record<string, ResolvedApp>,
): Record<string, ResolvedApp> {
	return Object.fromEntries(
		Object.entries(reusedApps).filter(([, app]) => app.devCommand !== false),
	);
}

/**
 * Ask whether to stop the other run. Defaults to leaving it alone: a bare
 * Enter must never kill servers in a terminal the developer cannot see.
 */
export async function promptTakeover(names: string[]): Promise<boolean> {
	const verb = names.length === 1 ? "is" : "are";
	return confirm({
		question: `${joinColoredNames(names)} ${verb} already running from another terminal.`,
		yes: "stop it and run here",
		no: "leave it running",
	});
}

/**
 * Ask whether to replace another run's servers that fail their health check.
 * Enter cancels this run: reusing them would serve the broken server.
 */
export async function promptUnhealthyTakeover(
	names: string[],
): Promise<boolean> {
	const one = names.length === 1;
	const verb = one ? "is" : "are";
	const failure = one ? "fails its" : "fail their";
	return confirm({
		question: `${joinColoredNames(names)} ${verb} running from another terminal, but ${failure} health check.`,
		yes: "stop it and run here",
		no: "cancel",
	});
}

/**
 * Stop whatever serves each app's port, so this run can bind it.
 *
 * The other `buncargo dev` tears itself down once its servers exit. It drops
 * only the host routes with its own pid and leaves the containers running.
 */
export async function stopRunningApps(
	apps: Record<string, ResolvedApp>,
	ports: Record<string, number>,
	options: {
		runtime: ContainerRuntimeAdapter | undefined;
		root: string;
	},
): Promise<string[]> {
	const workerNames: string[] = [];
	const portTargets: { name: string; port: number; stopGraceMs?: number }[] =
		[];

	for (const [name, app] of Object.entries(apps)) {
		// A worker has no port: it is stopped through the worker registry.
		if (app.port === undefined) {
			workerNames.push(name);
			continue;
		}
		const { stopGraceMs } = app;
		portTargets.push({ name, port: ports[name], stopGraceMs });
	}

	// One snapshot, stopped concurrently: no N serial grace waits.
	const snapshot =
		portTargets.length > 0
			? await createPortOwnerSnapshotAsync({
					runtime: options.runtime,
					skipContainers: options.runtime === undefined,
					ports: portTargets.map((t) => t.port),
					includeCwd: false,
				})
			: undefined;

	for (const { name, port } of portTargets) {
		const owner = snapshot?.owner(port);
		if (owner?.kind === "container") {
			throw new Error(
				`App "${name}" on port ${port} is served by container ${owner.container.name}, not by a dev server this run can take over.`,
			);
		}
	}

	const [workerResults, portResults] = await Promise.all([
		Promise.all(
			workerNames.map(async (name) =>
				(await stopWorker(options.root, name)) ? name : undefined,
			),
		),
		Promise.all(
			portTargets.map(async ({ name, port, stopGraceMs }) => {
				const owner = snapshot?.owner(port) ?? null;
				// Already gone: the other run exited between classification and here.
				if (!owner) return undefined;
				const released = await killPortOwnerFoundBy(async () => owner, port, {
					runtime: options.runtime,
					skipContainers: options.runtime === undefined,
					verbose: false,
					timeout: stopGraceMs,
				});
				if (!released) {
					throw new Error(
						`Could not free port ${port} for "${name}". Stop the process holding it and try again.`,
					);
				}
				return name;
			}),
		),
	]);

	const stopped = [...workerResults, ...portResults].filter(
		(name): name is string => name !== undefined,
	);

	if (stopped.length > 0) {
		log.info(`🛑 Stopped: ${joinColoredNames(stopped)}`);
	}
	return stopped;
}
