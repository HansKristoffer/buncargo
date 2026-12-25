import type { ContainerRuntimeAdapter } from "../container-runtime/types";
import { allocatedExtraPorts } from "../core/port-allocation";
import { appDialAuthority } from "../core/ports";
import {
	classifyPortOccupant,
	createPortOwnerSnapshotAsync,
	formatPortOwner,
	killPortOwner,
	type PortOwnerSnapshot,
} from "../core/process";
import { findWorker } from "../core/process/worker-ownership";
import { findRunsByRoot } from "../core/run-registry";
import type { PortAllocationMode, ResolvedApp } from "../types";
import * as log from "./log";

/**
 * How long a server already holding its port gets to answer its health
 * endpoint before it reads as unhealthy. It is up, so this is not its
 * startup budget (`healthTimeout`): a healthy one answers at once.
 */
const REUSE_PROBE_MS = 3000;

export interface ClassifiedCliApps {
	startApps: Record<string, ResolvedApp>;
	reusedApps: Record<string, ResolvedApp>;
	inferredReuseNames: string[];
	/**
	 * Reused apps whose server, from a sibling run of this checkout, failed its
	 * health check. The caller replaces them through the takeover or refuses.
	 */
	unhealthy: UnhealthyApp[];
	/**
	 * The port snapshot taken during classification, when every app in
	 * `startApps` was free and nothing was stopped since: wave 1 can reuse it
	 * instead of scanning ports a second time milliseconds later.
	 */
	portOwners?: PortOwnerSnapshot;
}

interface UnhealthyApp {
	name: string;
	port: number;
	url: string;
	/** The owning run has no terminal, so replacing it needs no question. */
	detached: boolean;
}

/** `stopped`: a leftover was killed. An object: a sibling run's server. */
export type UnhealthyHolder = "stopped" | { detached: boolean } | undefined;

type AppDecision =
	/** `freed`: a leftover on its port was just stopped, which outdates the snapshot. */
	| { kind: "start"; freed?: boolean }
	/** `inferred`: its port is held, and nothing it declares can say by whom. */
	| { kind: "reuse"; inferred?: boolean }
	| { kind: "unhealthy"; app: UnhealthyApp };

interface ClassifyCliAppsOptions {
	signal: AbortSignal;
	context: { root: string; projectName: string };
	runtime: ContainerRuntimeAdapter | undefined;
	portMode: PortAllocationMode;
	waitForServer: (url: string, timeout: number) => Promise<void>;
	/** Test seams; default to this machine's ports and processes. */
	readPortOwners?: typeof createPortOwnerSnapshotAsync;
	inspectHolder?: typeof inspectUnhealthyHolder;
}

/** The container of another project (or backend) on `port`, described; undefined for anything else. */
function foreignContainer(
	port: number,
	snapshot: PortOwnerSnapshot,
	{ context, runtime }: ClassifyCliAppsOptions,
): string | undefined {
	const owner = snapshot.owner(port, "containers");
	if (owner?.kind !== "container") return undefined;

	const ours = { ...context, runtime: runtime?.name };
	return classifyPortOccupant(owner, ours) === "fail"
		? formatPortOwner(port, owner, { runtime: runtime?.name })
		: undefined;
}

export function unhealthyAppMessage(app: UnhealthyApp): string {
	return `App "${app.name}" is already listening on port ${app.port}, but failed health check at ${app.url}.`;
}

/**
 * Who holds an app port that failed its health check, when it is a process of
 * this checkout.
 *
 * A leftover no live run owns (a dev server that outlived a run killed hard)
 * is stopped here: the spawner kills those anyway, so the failed probe must
 * not stop the run before it gets there. A sibling run's server is only
 * reported, because replacing it goes through the takeover, which also
 * reclaims the named hosts that run owns. When the registry cannot be read,
 * nothing is killed.
 */
async function inspectUnhealthyHolder(
	name: string,
	port: number,
	graceMs: number | undefined,
	options: ClassifyCliAppsOptions,
): Promise<UnhealthyHolder> {
	const { context, runtime } = options;
	const skipContainers = runtime === undefined;
	// Read fresh: the classification's snapshot is older than the wait for health.
	const owner = (
		await createPortOwnerSnapshotAsync({
			runtime,
			skipContainers,
			ports: [port],
		})
	).owner(port);
	const action = classifyPortOccupant(owner, {
		...context,
		runtime: runtime?.name,
	});
	if (action !== "kill") return undefined;

	const runs = await findRunsByRoot(context.root).catch(() => undefined);
	if (!runs) return undefined;

	const sibling = runs.find((run) =>
		run.apps.some((app) => app.name === name && app.pid !== undefined),
	);
	if (sibling) return { detached: sibling.detached === true };

	const released = await killPortOwner(port, {
		runtime,
		skipContainers,
		timeout: graceMs,
	});
	if (!released) return undefined;

	log.info(
		`🧹 Stopped a leftover "${name}" on port ${port}: no run owns it and it failed its health check`,
	);
	return "stopped";
}

/**
 * CLI-level port reuse, the counterpart to `prepareAppPort` in
 * `core/process/dev-servers.ts`. The two run at different moments and answer
 * different questions:
 *
 * - Here, before anything is spawned, a busy port means "something already
 *   serves this app". A passing `healthEndpoint` promotes it to a reuse and the
 *   app leaves the spawn set, so the spawner never sees it.
 * - There, about to bind the port, ownership decides: a container from this
 *   compose project is reused, an orphan process from this repo is killed, and
 *   anything else fails.
 *
 * Ordering makes them consistent for processes: whatever the CLI marks
 * `start` had a free port at classification time. A *foreign container*
 * publishing an app port would pass the health probe yet fail the spawner, so
 * that check runs here via {@link classifyPortOccupant}. Plain processes stay
 * with the health probe: a sibling `buncargo dev` is a legitimate reuse and its
 * reported cwd is not a reliable owner signal. Only when the probe fails does
 * the cwd count, and only together with the run registry: see
 * {@link inspectUnhealthyHolder}.
 */
export async function classifyCliApps(
	apps: Record<string, ResolvedApp>,
	ports: Record<string, number>,
	options: ClassifyCliAppsOptions,
): Promise<ClassifiedCliApps> {
	const {
		signal,
		readPortOwners = createPortOwnerSnapshotAsync,
		inspectHolder = inspectUnhealthyHolder,
	} = options;
	signal.throwIfAborted();
	// One reading answers both questions for every app port (busy, and held by
	// a foreign container) instead of an `lsof` and a container listing per app.
	const snapshot = await readPortOwners({
		signal,
		includeCwd: false,
		runtime: options.runtime,
		skipContainers: options.runtime === undefined,
		ports: [
			...Object.keys(apps).flatMap((name) => ports[name] ?? []),
			...allocatedExtraPorts(apps, ports, options.portMode),
		],
	});

	const decide = async (
		name: string,
		config: ResolvedApp,
	): Promise<AppDecision> => {
		if (config.port === undefined) {
			const live = await findWorker(options.context.root, name, signal);
			return { kind: live ? "reuse" : "start" };
		}
		const port = ports[name];
		if (port === undefined || !snapshot.isBusy(port)) return { kind: "start" };

		const conflict = foreignContainer(port, snapshot, options);
		if (conflict) {
			throw new Error(
				`App "${name}" cannot use port ${port}: ${conflict}. Stop it or change the port before running this app.`,
			);
		}

		const { readiness } = config;
		// Only a declared endpoint is asked: the default `/` would take any
		// answer, so the port being held is all a probe could learn.
		if (readiness.kind !== "http" || !readiness.declared) {
			return { kind: "reuse", inferred: true };
		}

		const authority = appDialAuthority(config.host) ?? "localhost";
		const url = `http://${authority}:${port}${readiness.path}`;
		try {
			await options.waitForServer(url, REUSE_PROBE_MS);
			return { kind: "reuse" };
		} catch {
			const holder = await inspectHolder(
				name,
				port,
				config.stopGraceMs,
				options,
			);
			if (holder === "stopped") return { kind: "start", freed: true };

			const app = { name, port, url, detached: holder?.detached === true };
			if (holder) return { kind: "unhealthy", app };
			throw new Error(
				`${unhealthyAppMessage(app)} Stop the existing process or free the port before reusing it.`,
			);
		}
	};
	const decisions = await Promise.all(
		Object.entries(apps).map(async ([name, config]) => ({
			name,
			config,
			decision: await decide(name, config),
		})),
	);

	const classified: ClassifiedCliApps = {
		startApps: {},
		reusedApps: {},
		inferredReuseNames: [],
		unhealthy: [],
		portOwners: snapshot,
	};
	for (const { name, config, decision } of decisions) {
		if (decision.kind === "start") {
			classified.startApps[name] = config;
			if (decision.freed) classified.portOwners = undefined;
			continue;
		}
		classified.reusedApps[name] = config;
		if (decision.kind === "unhealthy") classified.unhealthy.push(decision.app);
		else if (decision.inferred) classified.inferredReuseNames.push(name);
	}
	return classified;
}
