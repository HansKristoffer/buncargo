import { existsSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { typedSwitch } from "hanzio";
import { containerPortOwners } from "../../container-runtime/containers";
import { containerRuntimeDisplayName } from "../../container-runtime/names";
import type { ContainerRuntimeAdapter } from "../../container-runtime/types";
import { manualComposeDownCommand } from "../../docker/binary";
import {
	dockerContainerPortOwners,
	dockerContainerPortOwnersAsync,
} from "../../docker/port-lookup";
import { CONFIG_FILES } from "../../loader/find-config-file";
import type { ContainerRuntimeName, PortContainerOwner } from "../../types";
import { type Clock, MONOTONIC_CLOCK } from "../clock";
import { pollWith } from "../deadline";
import { externalStackProjectName, getProjectName } from "../ports";
import {
	matchesProcessIdentityAsync,
	readProcessIdentitiesAsync,
} from "../process-identity";
import { cliName } from "../runtime-flags";
import {
	type BindProbeResult,
	canBindPort,
	probePortBind,
	waitForPortsReleased,
} from "./port-probe";
import {
	emptyListenerSnapshot,
	type ListenerSnapshot,
	type ListeningInodesByPort,
	readLinuxListeningInodes,
	readLinuxListeningInodesAsync,
	readListenerSnapshot,
	readListenerSnapshotAsync,
	readProcessCwds,
	readProcessCwdsAsync,
	resolveLinuxInodeOwners,
} from "./port-snapshot";
import { collectProcessTree, signalProcessTree } from "./signal-tree";

export { collectProcessTree, signalProcessTree };

/**
 * Who is holding a TCP port: a local process tree, a container, or nobody.
 * Everything here shells out to `lsof` / `netstat` / a container CLI, so every
 * helper degrades to "unknown" rather than throwing.
 */

export type { PortContainerOwner };

/** What the synchronous lookups take: they ask Docker, and only Docker. */
export interface SyncPortOwnerOptions {
	skipContainers?: boolean;
	/** Listeners to leave out, e.g. our own daemon sharing the port. */
	ignorePids?: number[];
}

/** What a lookup reads of a runtime: its name and its one listing. */
type PortOwnerRuntime = Pick<ContainerRuntimeAdapter, "name" | "containers">;

export interface PortOwnerLookupOptions extends SyncPortOwnerOptions {
	/**
	 * Runtime to ask about container-held ports. Defaults to Docker, which
	 * suits the callers that omit it (the `:443` squatter check, dev-server
	 * ports): their holder is a local process and the container lookup only
	 * enriches the message. Service ports, which a container on either runtime
	 * can hold, pass the resolved one. Only the async lookups take it.
	 */
	runtime?: PortOwnerRuntime;
	/**
	 * Runtimes to ask when the selected one has no container on the port.
	 *
	 * A container left by the other backend is invisible to the selected
	 * runtime, so the message would name the daemon that owns the socket
	 * (`com.docker.backend`) instead of the container. Passed in rather than
	 * resolved here so `core/` stays below the runtime-resolution layer, and so
	 * `killPortOwner`'s poll loop does not probe every runtime ten times a
	 * second for an answer only the startup check reports.
	 */
	fallbackRuntimes?: PortOwnerRuntime[];
}

/**
 * Who holds a port. `unidentified`: nothing this user can list holds it, yet
 * it cannot be bound: a root process `lsof` hides, often a macOS service
 * (Screen Sharing on :5900, AirPlay on :5000/:7000). Never one of ours, so
 * always foreign.
 */
export type PortOwner =
	| {
			kind: "process";
			/** Never empty. */
			pids: number[];
			command?: string;
			cwd?: string;
	  }
	| { kind: "container"; container: PortContainerOwner }
	| { kind: "unidentified" };

/**
 * Who still holds a port a snapshot found taken, read again until it is free
 * or `timeoutMs` passes. A snapshot is read once for a whole wave, and the
 * process it names may have exited since (an app of the run that was just
 * stopped, still exiting then): that port is free, not a reason to refuse.
 */
export async function currentPortOwner(
	lookup: () => Promise<PortOwner | null>,
	timeoutMs: number,
	clock: Clock = MONOTONIC_CLOCK,
): Promise<PortOwner | null> {
	let owner: PortOwner | null = null;
	const isFree = async () => {
		owner = await lookup();
		return owner === null;
	};
	await pollWith(clock, isFree, { timeoutMs, intervalMs: 100 });
	return owner;
}

/**
 * An owner lookup that also catches the holders it cannot see.
 *
 * A port `lsof` and the container runtime report free but that will not bind
 * is held by something invisible to this user; an app given that port drifts
 * to the next one or never answers. Binding is only tried when the lookup
 * found nothing, so ports our own containers and processes hold are never
 * touched.
 */
export function withBindProbe(
	lookup: (port: number) => PortOwner | null,
	canBind: (port: number) => boolean = canBindPort,
): (port: number) => PortOwner | null {
	return (port) =>
		lookup(port) ?? (canBind(port) ? null : { kind: "unidentified" });
}

/**
 * The pids listening on `port`, read fresh and directly: no bind probe that
 * could miss an address-specific listener, and no containers asked.
 */
function listeningPids(port: number): number[] {
	return readListenerSnapshot([port]).pidsByPort.get(port) ?? [];
}

/**
 * One map from every runtime's reading. The selected runtime wins a port
 * both claim: it is the one this run can start, exec into and tear down. A
 * runtime that could not answer simply is not the owner.
 */
export function mergeContainerOwners(
	readings: {
		name: ContainerRuntimeName;
		owners: Map<number, PortContainerOwner> | undefined;
	}[],
): Map<number, PortContainerOwner> {
	const merged = new Map<number, PortContainerOwner>();

	for (const { name, owners } of readings) {
		for (const [port, owner] of owners ?? []) {
			if (!merged.has(port)) merged.set(port, { ...owner, runtime: name });
		}
	}

	return merged;
}

/**
 * Answers "who holds this port" for many ports from one reading of the system.
 *
 * A dev run asks in four places (the port allocator, the service preflight,
 * the CLI's app classifier and the spawner) for every service and app port;
 * reading per answer would fork `lsof`, `docker ps` and `ps` each time.
 *
 * Deliberately a snapshot, not a cache with invalidation: it is created for a
 * phase, used, and thrown away. Anything that changes ownership on purpose,
 * such as `killPortOwner` and the takeover, takes a fresh reading instead.
 */
export interface PortOwnerSnapshot {
	/** A container-only check never needs the pids of a host listener. */
	owner(port: number, scope?: "containers"): PortOwner | null;
	isBusy(port: number): boolean;
}

interface SnapshotOptions {
	/**
	 * Exhaustive list of ports this snapshot will be asked about.
	 *
	 * When supplied and every port is already covered by `containers`, host
	 * listener lookup is skipped completely. Callers that may probe ports
	 * beyond an initial set (port allocation, `status` planning) pass
	 * `cwdPorts` instead and leave `ports` unset.
	 */
	ports?: number[];
	/**
	 * Ports whose working directories should be pre-batched up front. Defaults
	 * to `ports`; any other port resolves lazily if queried.
	 */
	cwdPorts?: number[];
	includeCwd?: boolean;
	/**
	 * Processes that probably hold the ports, such as a live run's apps. On
	 * Linux they and what they started are looked at first, and only for a port
	 * none of them holds is every process on the machine.
	 */
	likelyPids?: readonly number[];
}

/** One reading of the system, for {@link snapshotOf} to answer from. */
interface PortReadings {
	containers: ReadonlyMap<number, PortContainerOwner>;
	/** The listeners with their pids; none yet beside `sockets`. */
	listeners: ListenerSnapshot;
	/**
	 * Linux: the listening sockets alone. Finding their pids scans every
	 * `/proc/<pid>/fd`, so it waits for a question that needs one.
	 */
	sockets?: ListeningInodesByPort;
	/** Working directories read already; any other is read when asked for. */
	cwds?: Map<number, string | undefined>;
}

/**
 * The ports whose listeners have to be read: not explained by a container,
 * nor proven free by a local bind probe. Undefined means the caller may query
 * arbitrary ports later.
 *
 * A quick bind probe (~0.1ms per port) avoids reading `/proc/net/tcp{,6}`
 * (~25ms on Linux) or forking `lsof` (~30ms on macOS) when every asked port
 * binds cleanly. Privileged or otherwise `"unprobeable"` ports stay in, so
 * host listener lookup still runs for them (e.g. `:443` squatters).
 */
export function portsToRead(
	ports: readonly number[] | undefined,
	containers: ReadonlyMap<number, PortContainerOwner> | undefined,
	probe: (port: number) => BindProbeResult,
): number[] | undefined {
	return ports?.filter(
		(port) => !containers?.has(port) && probe(port) !== "free",
	);
}

/** Answers from one reading of the system. */
export function snapshotOf(
	{ containers, listeners, sockets, cwds = new Map() }: PortReadings,
	options: SyncPortOwnerOptions & SnapshotOptions = {},
): PortOwnerSnapshot {
	const ignored = new Set(options.ignorePids);
	const cwdPorts = options.cwdPorts ?? options.ports ?? [];

	function pidsOn(port: number): number[] {
		if (sockets?.has(port)) {
			// The socket table was already filtered to the requested ports. Resolve
			// them together once, on the first request that actually needs a pid.
			const found = resolveLinuxInodeOwners(sockets, options.likelyPids);
			sockets = undefined;
			for (const [held, pids] of found.pidsByPort)
				listeners.pidsByPort.set(held, pids);
			for (const [pid, command] of found.commandByPid)
				listeners.commandByPid.set(pid, command);
		}
		const pids = listeners.pidsByPort.get(port) ?? [];
		return pids.filter((pid) => !ignored.has(pid));
	}

	function cwdOf(pid: number): string | undefined {
		if (!cwds.has(pid)) {
			// The first request resolves every pid this snapshot could be asked
			// about, so a run pays one call rather than one per app.
			const wanted = new Set([
				pid,
				...cwdPorts.flatMap((port) => pidsOn(port)),
			]);
			const unread = [...wanted].filter((each) => !cwds.has(each));
			const found = readProcessCwds(unread);
			for (const each of unread) cwds.set(each, found.get(each));
		}
		return cwds.get(pid);
	}

	return {
		owner(port, scope) {
			const container = containers.get(port);
			if (container) return { kind: "container", container };
			if (scope === "containers") return null;

			const pids = pidsOn(port);
			if (pids.length === 0) return null;
			return {
				kind: "process",
				pids,
				command: listeners.commandByPid.get(pids[0]),
				cwd: options.includeCwd === false ? undefined : cwdOf(pids[0]),
			};
		},
		isBusy(port) {
			if (containers.has(port)) return true;
			// A socket of this user proves occupancy. Ignoring individual pids
			// or checking a different user's socket still needs the full lookup.
			const uids = [...(sockets?.get(port)?.values() ?? [])];
			const isOurs = uids.some((uid) => uid === process.getuid?.());
			if (isOurs && ignored.size === 0) return true;
			return pidsOn(port).length > 0;
		},
	};
}

/**
 * A snapshot read synchronously. It asks Docker alone: any other runtime is
 * read through its async listing, in {@link createPortOwnerSnapshotAsync}.
 */
export function createPortOwnerSnapshot(
	options: SyncPortOwnerOptions & SnapshotOptions = {},
): PortOwnerSnapshot {
	const containers = options.skipContainers
		? new Map<number, PortContainerOwner>()
		: dockerContainerPortOwners();
	const ports = portsToRead(options.ports, containers, probePortBind);
	const sockets = readLinuxListeningInodes(ports);
	const listeners = sockets
		? emptyListenerSnapshot()
		: readListenerSnapshot(ports);
	return snapshotOf({ containers, listeners, sockets }, options);
}

/** One cancellable reading per phase; listener and container listings run together. */
export async function createPortOwnerSnapshotAsync(
	options: PortOwnerLookupOptions &
		SnapshotOptions & {
			/** Container-held ports, when the caller has listed them already. */
			containers?: ReadonlyMap<number, PortContainerOwner>;
			/**
			 * Ask the container runtime even when every port in `ports` bound freely:
			 * for conflict-diagnosis calls made after a runtime already reported a port
			 * in use (a restarting container or a hermetic test stub may not hold the
			 * host socket at the instant of the bind probe).
			 */
			alwaysReadContainers?: boolean;
			signal?: AbortSignal;
		} = {},
): Promise<PortOwnerSnapshot> {
	const { signal } = options;
	signal?.throwIfAborted();

	const ports = portsToRead(options.ports, options.containers, probePortBind);
	const readContainers = () => {
		// Every asked port bound cleanly on loopback and wildcard addresses: no
		// published container holds one either, so skip `docker ps`.
		const isAllFree = ports?.length === 0 && !options.alwaysReadContainers;
		return isAllFree
			? new Map<number, PortContainerOwner>()
			: readContainerOwners(options, signal);
	};
	const [containers, { listeners, sockets }] = await Promise.all([
		options.containers ?? readContainers(),
		readListeners(ports, signal),
	]);
	if (sockets || options.includeCwd === false)
		return snapshotOf({ containers, listeners, sockets }, options);

	// Each `lsof` is a fork: every cwd this snapshot may be asked for in one.
	// A container holds its port itself, so only process holders need a cwd.
	const cwdPorts = options.cwdPorts ??
		options.ports ?? [...listeners.pidsByPort.keys()];
	const pids = cwdPorts
		.filter((port) => !containers.has(port))
		.flatMap((port) => listeners.pidsByPort.get(port) ?? []);
	const found = await readProcessCwdsAsync([...new Set(pids)], signal);
	const cwds = new Map(pids.map((pid) => [pid, found.get(pid)]));
	signal?.throwIfAborted();

	return snapshotOf({ containers, listeners, cwds }, options);
}

/** Listening sockets alone on Linux, else (or without `/proc/net`) `lsof`'s listeners. */
async function readListeners(
	ports: readonly number[] | undefined,
	signal: AbortSignal | undefined,
): Promise<Pick<PortReadings, "listeners" | "sockets">> {
	const sockets = await readLinuxListeningInodesAsync(signal, ports);
	if (sockets) return { listeners: emptyListenerSnapshot(), sockets };
	return { listeners: await readListenerSnapshotAsync(signal, ports) };
}

/**
 * The containers of every runtime a lookup asks. The selected one (Docker by
 * default) wins a port two claim.
 */
async function readContainerOwners(
	options: PortOwnerLookupOptions,
	signal: AbortSignal | undefined,
): Promise<Map<number, PortContainerOwner>> {
	if (options.skipContainers) return new Map();

	const { runtime, fallbackRuntimes = [] } = options;
	const selected = runtime?.name ?? "docker";
	const asked = [
		{
			name: selected,
			owners: runtime
				? containerPortOwners(runtime, signal)
				: dockerContainerPortOwnersAsync(signal),
		},
		...fallbackRuntimes
			.filter((other) => other.name !== selected)
			.map((other) => ({
				name: other.name,
				owners: containerPortOwners(other, signal),
			})),
	];
	const owners = await Promise.all(asked.map((reading) => reading.owners));
	return mergeContainerOwners(
		asked.map(({ name }, index) => ({ name, owners: owners[index] })),
	);
}

/**
 * Who holds one port, read fresh: for the paths that change ownership on
 * purpose (a kill, a takeover) and must not act on an older reading. Asking
 * about several ports at once is {@link createPortOwnerSnapshotAsync}.
 */
export async function getPortOwnerAsync(
	port: number,
	options: PortOwnerLookupOptions & { signal?: AbortSignal } = {},
): Promise<PortOwner | null> {
	const snapshot = await createPortOwnerSnapshotAsync({
		...options,
		ports: [port],
	});

	return snapshot.owner(port);
}

/** {@link getPortOwnerAsync}, blocking: asks Docker alone about containers. */
export function getPortOwner(
	port: number,
	options: SyncPortOwnerOptions = {},
): PortOwner | null {
	return createPortOwnerSnapshot({
		...options,
		ports: [port],
	}).owner(port);
}

/** The PID of the process listening on `port`, or null when none is. */
export function getProcessOnPort(port: number): number | null {
	return listeningPids(port)[0] ?? null;
}

/**
 * Check if a port is currently in use.
 *
 * Ownership-based: reports a listening process or published container port.
 * Compare with `isTcpPortOpen` in `core/network.ts`, which connect-probes.
 */
export function isPortInUse(
	port: number,
	options: SyncPortOwnerOptions = {},
): boolean {
	return getPortOwner(port, options) !== null;
}

type KillPortOwnerOptions = PortOwnerLookupOptions & {
	verbose?: boolean;
	timeout?: number;
	/**
	 * Stop the holder only while it is still these processes, the ones a
	 * caller judged: a port that changed hands since (a new start of the
	 * checkout) is somebody else's, and is left alone.
	 */
	onlyPids?: readonly number[];
};

export function killPortOwner(
	port: number,
	options: KillPortOwnerOptions = {},
): Promise<boolean> {
	const { onlyPids } = options;
	if (onlyPids === undefined) {
		return killPortOwnerFoundBy(getPortOwnerAsync, port, options);
	}

	const expected = onlyPids.join();
	const sameHolder = async (_port: number, lookup: PortOwnerLookupOptions) => {
		const current = await getPortOwnerAsync(port, lookup);
		const same =
			current?.kind === "process" && current.pids.join() === expected;
		return same ? current : null;
	};
	return killPortOwnerFoundBy(sameHolder, port, options);
}

/** `killPortOwner` with the lookup that finds the holder passed in. */
export async function killPortOwnerFoundBy(
	lookup: (
		port: number,
		options: PortOwnerLookupOptions,
	) => Promise<PortOwner | null>,
	port: number,
	options: KillPortOwnerOptions = {},
): Promise<boolean> {
	const { verbose = false, timeout = 5000 } = options;
	const { runtime, skipContainers, ignorePids } = options;
	const owner = await lookup(port, { runtime, skipContainers, ignorePids });
	if (!owner) return false;

	// The process holding a published port is the runtime's own (Docker
	// Desktop's backend, the `container` forwarder): signalling it takes down
	// every container on the machine, and still not this one.
	if (owner.kind === "container") {
		const project = owner.container.composeProject;
		throw new Error(
			`Port ${port} is held by container ${owner.container.name}${
				project ? ` (project ${project})` : ""
			}, which buncargo does not kill. Stop the run that owns it (\`${cliName()} stop --all\` in its checkout), or stop the container itself.`,
		);
	}

	// Nothing this user can signal.
	if (owner.kind === "unidentified") return false;

	if (verbose) {
		console.log(
			`   Killing process ${owner.pids.join(", ")} on port ${port}...`,
		);
	}

	const originalIdentities = await readProcessIdentitiesAsync(owner.pids);
	for (const pid of owner.pids) {
		signalProcessTree(pid, "SIGTERM");
	}

	// A port this user cannot bind (`:443`) is released once nothing listens.
	const isReleased = () => {
		const probe = probePortBind(port);
		if (probe === "free") return true;
		if (probe === "in-use") return false;
		return listeningPids(port).length === 0;
	};
	const waitReleased = async (timeoutMs: number) => {
		const held = await waitForPortsReleased([port], {
			timeoutMs,
			canBind: isReleased,
		});
		return held.length === 0;
	};

	if (await waitReleased(timeout)) {
		if (verbose) console.log(`   ✓ Port ${port} released`);
		return true;
	}

	if (verbose) {
		console.log(`   Process on port ${port} didn't exit, sending SIGKILL...`);
	}

	// Only a listener that is still the process asked to stop: an unrelated
	// one may have taken the port since.
	for (const pid of listeningPids(port)) {
		const identity = originalIdentities.get(pid);
		const isSameProcess =
			identity && (await matchesProcessIdentityAsync(pid, identity));
		if (isSameProcess) signalProcessTree(pid, "SIGKILL");
	}

	const released = await waitReleased(500);
	if (verbose) {
		console.log(
			released
				? `   ✓ Port ${port} released after SIGKILL`
				: `   ⚠ Port ${port} still in use`,
		);
	}
	return released;
}

export type PortOccupantAction = "reuse" | "kill" | "fail" | "free";

/** A directory that is a checkout of its own: a Git clone or worktree, or a buncargo project. */
function isCheckoutRoot(dir: string): boolean {
	return [".git", ...CONFIG_FILES].some((name) => existsSync(join(dir, name)));
}

export function classifyPortOccupant(
	owner: PortOwner | null,
	options: {
		root: string;
		projectName: string;
		/** The backend this run will use; anything else cannot be reused. */
		runtime?: ContainerRuntimeName;
		/** Whether a directory under the root is a checkout of its own. Default: the file system. */
		isCheckoutRoot?: (dir: string) => boolean;
	},
): PortOccupantAction {
	if (!owner) return "free";
	if (owner.kind === "unidentified") return "fail";
	if (owner.kind === "container") {
		// A container of ours on the other backend still has to go: this run
		// cannot start, exec into or tear it down through the runtime it chose.
		const sameRuntime =
			options.runtime === undefined ||
			owner.container.runtime === undefined ||
			owner.container.runtime === options.runtime;

		// An integration's stack (the Supabase CLI) labels its containers with
		// the shortened name it was given: those are this run's too.
		const project = owner.container.composeProject;
		const isOurProject =
			project === options.projectName ||
			project === externalStackProjectName(options.projectName);

		return sameRuntime && project && isOurProject ? "reuse" : "fail";
	}

	const localPath =
		owner.cwd === undefined ? undefined : relative(options.root, owner.cwd);
	const isUnderRoot =
		localPath !== undefined &&
		localPath !== ".." &&
		!localPath.startsWith("../") &&
		!localPath.startsWith("..\\") &&
		!isAbsolute(localPath);
	if (isUnderRoot) {
		// A worktree checked out inside this one (`.claude/worktrees/x`) is
		// another checkout: its processes are never this run's to kill.
		const isCheckout = options.isCheckoutRoot ?? isCheckoutRoot;
		const segments = localPath.split(sep).filter(Boolean);
		const nested = segments.some((_, index) =>
			isCheckout(join(options.root, ...segments.slice(0, index + 1))),
		);
		return nested ? "fail" : "kill";
	}
	return "fail";
}

/** What tells a checkout's stale stacks from its current ones and from other checkouts'. */
export interface CheckoutStacks {
	root: string;
	/** The configured `projectPrefix`. */
	projectPrefix: string;
}

/**
 * The Compose project of a stack this checkout left under a name it no longer
 * runs under, or undefined.
 *
 * Renaming `projectPrefix` renames every stack of the checkout, and the old
 * stack keeps publishing the ports the new one is given. Every name the
 * checkout runs under now (dev, `ci`, any suffix, a worktree suffix) starts
 * with `<projectPrefix>-<directory>`, so a stack labelled with this root whose
 * name does not is from an older config. A suffixed environment of the
 * current config (an E2E stack) does, and is never stale. Only buncargo's own
 * `buncargo.root` label counts: a stack of another root, or one buncargo did
 * not create, is never this checkout's to remove.
 */
export function staleStackProject(
	container: PortContainerOwner,
	checkout: CheckoutStacks,
): string | undefined {
	const project = container.composeProject;
	if (!project || container.root !== checkout.root) return undefined;

	const current = getProjectName(
		checkout.projectPrefix,
		undefined,
		checkout.root,
	);
	const isCurrent = project === current || project.startsWith(`${current}-`);
	return isCurrent ? undefined : project;
}

function describeStaleStack(
	project: string,
	runtime: ContainerRuntimeName,
): string {
	const what =
		"a stale stack of this checkout, left under the project name its config used before";
	// Apple's CLI removes containers by id, not a project by name, and only
	// the one holding this port is known here.
	const bin = cliName();
	const remove = typedSwitch(runtime, {
		docker: () =>
			`Remove it with \`${manualComposeDownCommand(project)}\` (its volumes are kept), or start with \`${bin} dev --replace-stale\`, which does that first.`,
		apple: () =>
			`Start with \`${bin} dev --replace-stale\` to remove it first (its volumes are kept); ${containerRuntimeDisplayName(runtime)} removes containers by id, not a project by name.`,
	});
	return `${what}. ${remove}`;
}

/**
 * A process name with its open parentheses closed and the cut marked with
 * `…`: Linux cuts a process name at 15 characters (`next-server (v16.4.5)`
 * reads `next-server (v1`).
 */
function closeParens(command: string): string {
	let open = 0;
	for (const char of command) {
		if (char === "(") open += 1;
		else if (char === ")" && open > 0) open -= 1;
	}
	return open === 0 ? command : `${command}…${")".repeat(open)}`;
}

export function formatPortOwner(
	port: number,
	owner: PortOwner,
	options: {
		runtime?: ContainerRuntimeName;
		/** This run's checkout, so a stale stack of it is named as one. */
		checkout?: CheckoutStacks;
	} = {},
): string {
	if (owner.kind === "container") {
		const { container } = owner;
		const project = container.composeProject
			? ` (project ${container.composeProject})`
			: "";

		const base = `port ${port} held by container ${container.name}${project}`;
		const selected = options.runtime;
		const holder = container.runtime;

		// Checked before the runtime mismatch: that advice (`dev --down` on the
		// other runtime) stops this checkout's current name, not the old one.
		const stale = options.checkout
			? staleStackProject(container, options.checkout)
			: undefined;
		if (stale) {
			const staleRuntime = holder ?? selected ?? "docker";
			return `${base}, ${describeStaleStack(stale, staleRuntime)}`;
		}

		// Name the backend only when it is not the one this run selected. The
		// runtime is a product name, so it goes after the noun: "Apple
		// container" cannot qualify "container".
		if (selected !== undefined && holder !== undefined && holder !== selected) {
			return `${base}, running on ${containerRuntimeDisplayName(holder)} while this project is configured for ${containerRuntimeDisplayName(selected)}. Stop it with \`${cliName()} dev --down --runtime=${holder}\`, or set docker.runtime to "${holder}".`;
		}
		return base;
	}
	if (owner.kind === "unidentified") {
		return `port ${port} is held by an unidentified process (one this user cannot list, often a system service)`;
	}

	const command = owner.command ? ` (${closeParens(owner.command)})` : "";
	const cwd = owner.cwd ? ` in ${owner.cwd}` : "";
	const pid = owner.pids[0];
	return `port ${port} held by process ${pid}${command}${cwd}`;
}
