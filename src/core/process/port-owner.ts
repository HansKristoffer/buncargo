import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { promiseTimeout, typedSwitch } from "hanzio";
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
import { externalStackProjectName, getProjectName } from "../ports";
import {
	matchesProcessIdentityAsync,
	readProcessIdentitiesAsync,
} from "../process-identity";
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
	 * Runtime to ask about container-held ports.
	 *
	 * Defaults to Docker, which is right for the callers that leave it out: the
	 * `:443` squatter check and the dev-server ports, where the holder is a
	 * local process and the container lookup only enriches the message. The
	 * service ports, where the holder really can be a container on either
	 * runtime, pass the resolved one. Read through the runtime's async
	 * listing, so only the async lookups take it.
	 */
	runtime?: PortOwnerRuntime;
	/**
	 * Runtimes to ask when the selected one has no container on the port.
	 *
	 * A container left behind by the other backend still holds the port, but to
	 * the selected runtime it is invisible, so the message degrades to the
	 * daemon process that owns the socket (`com.docker.backend`) rather than
	 * "the Docker container from this same project". Passed in rather than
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

const BIND_PROBE_HOSTS = ["127.0.0.1", "::1", "0.0.0.0", "::"] as const;

type BindProbeResult = "free" | "in-use" | "unprobeable";

/**
 * Probe whether `port` can be bound locally across loopback and wildcard
 * addresses.
 *
 * Returns `"in-use"` on `EADDRINUSE`, `"unprobeable"` when binding is denied
 * (`EACCES`/`EPERM`, e.g. privileged ports `< 1024` as a non-root user) or no
 * address bound, and `"free"` only when at least one address bound cleanly and
 * none reported `"in-use"` or `"unprobeable"`.
 */
function probePortBind(port: number): BindProbeResult {
	let bound = false;
	for (const hostname of BIND_PROBE_HOSTS) {
		try {
			Bun.listen({ hostname, port, socket: { data() {} } }).stop(true);
			bound = true;
		} catch (error) {
			const code = (error as { code?: string }).code;
			if (code === "EADDRINUSE") return "in-use";
			if (code === "EACCES" || code === "EPERM") return "unprobeable";
		}
	}
	return bound ? "free" : "unprobeable";
}

/**
 * Whether this process could listen on `port` right now.
 *
 * Every address is tried because they do not block each other: a listener on
 * `0.0.0.0` still lets `127.0.0.1` bind, and the reverse. Only `EADDRINUSE`
 * counts as busy; an address the machine lacks (IPv6 turned off) or a
 * privileged port this user cannot bind (`EACCES`) says nothing.
 */
export function canBindPort(port: number): boolean {
	return probePortBind(port) !== "in-use";
}

interface Polling {
	timeoutMs: number;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
}

export interface PortReleaseWait extends Polling {
	canBind?: (port: number) => boolean;
}

/**
 * Wait, up to `timeoutMs`, until every port binds. Resolves with the ports
 * still held at the deadline. A free port costs one bind probe and no wait.
 */
export async function waitForPortsReleased(
	ports: readonly number[],
	{
		timeoutMs,
		canBind = canBindPort,
		sleep = promiseTimeout,
		now = performance.now.bind(performance),
	}: PortReleaseWait,
): Promise<number[]> {
	const deadline = now() + timeoutMs;
	let held = ports.filter((port) => !canBind(port));
	let delayMs = 10;
	while (held.length > 0 && now() < deadline) {
		await sleep(Math.min(delayMs, Math.max(0, deadline - now())));
		held = held.filter((port) => !canBind(port));
		delayMs = Math.min(100, delayMs * 2);
	}
	return held;
}

/**
 * Who still holds a port a snapshot found taken, read again until it is free
 * or `timeoutMs` passes. A snapshot is read once for a whole wave, and the
 * process it names may have exited since (an app of the run that was just
 * stopped, still exiting then): that port is free, not a reason to refuse.
 */
export async function currentPortOwner(
	lookup: () => Promise<PortOwner | null>,
	{
		timeoutMs,
		sleep = promiseTimeout,
		now = performance.now.bind(performance),
	}: Polling,
): Promise<PortOwner | null> {
	const deadline = now() + timeoutMs;
	for (;;) {
		const owner = await lookup();
		if (!owner || now() >= deadline) return owner;
		await sleep(Math.min(100, Math.max(0, deadline - now())));
	}
}

/**
 * An owner lookup that also catches the holders it cannot see.
 *
 * The lookup answers from `lsof` and the container runtime. A port it reports
 * free but that will not bind is held by something invisible to this user, and
 * an app given that port drifts to the next one or never answers, which tore
 * down healthy apps along with it. Binding is only tried when the lookup found
 * nothing, so ports our own containers and processes hold are never touched.
 */
export function withBindProbe(
	lookup: (port: number) => PortOwner | null,
	canBind: (port: number) => boolean = canBindPort,
): (port: number) => PortOwner | null {
	return (port) =>
		lookup(port) ?? (canBind(port) ? null : { kind: "unidentified" });
}

function parsePids(output: string): number[] {
	const pids = new Set<number>();
	for (const line of output.split("\n")) {
		const pid = Number.parseInt(line.trim(), 10);
		if (!Number.isNaN(pid) && pid > 0) {
			pids.add(pid);
		}
	}
	return Array.from(pids);
}

function getListeningPids(port: number): number[] {
	if (process.platform === "linux") {
		return readListenerSnapshot([port]).pidsByPort.get(port) ?? [];
	}
	try {
		const output = execFileSync(
			"lsof",
			["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"],
			{
				encoding: "utf-8",
				stdio: ["pipe", "pipe", "pipe"],
			},
		);
		return parsePids(output);
	} catch {
		return [];
	}
}

/** The runtimes a lookup asks, the selected one (Docker by default) first. */
function runtimesToAsk(options: PortOwnerLookupOptions): {
	name: ContainerRuntimeName;
	owners: (signal?: AbortSignal) => Promise<Map<number, PortContainerOwner>>;
}[] {
	if (options.skipContainers) return [];

	const selected = options.runtime;
	const selectedName = selected?.name ?? "docker";

	const fallbacks = (options.fallbackRuntimes ?? [])
		.filter((other) => other.name !== selectedName)
		.map((other) => ({
			name: other.name,
			owners: (signal?: AbortSignal) => containerPortOwners(other, signal),
		}));

	return [
		{
			name: selectedName,
			owners: (signal) =>
				selected
					? containerPortOwners(selected, signal)
					: dockerContainerPortOwnersAsync(signal),
		},
		...fallbacks,
	];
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
 * A dev run asks the same question in four places (the port allocator, the
 * service preflight, the CLI's app classifier and the spawner) for every
 * service and app port. Each answer used to cost an `lsof`, a `docker ps`, a
 * `ps` and a second `lsof`, so a small config forked about thirty times before
 * the first dev server started.
 *
 * Deliberately a snapshot, not a cache with invalidation: it is created for a
 * phase, used, and thrown away. Anything that changes ownership on purpose,
 * such as `killPortOwner` and the takeover, takes a fresh reading instead.
 */
export interface PortOwnerSnapshot {
	owner(port: number): PortOwner | null;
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
	listeners?: ListenerSnapshot;
	containers?: Map<number, PortContainerOwner>;
	cwds?: Map<number, string | undefined>;
	/**
	 * Linux-only lazy listening inodes from `/proc/net/tcp{,6}`. When supplied,
	 * `/proc/<pid>/fd` is scanned only if a queried port actually listens.
	 */
	linuxInodes?: ListeningInodesByPort;
	/** Optional bind probe override (for deterministic tests of unprobeable ports). */
	bindProbe?: (port: number) => BindProbeResult;
}

/** Ports in `ports` not already explained by `containers`. */
function uncoveredPorts(
	ports: readonly number[] | undefined,
	containers: ReadonlyMap<number, PortContainerOwner> | undefined,
): number[] | undefined {
	if (!ports) return undefined;
	if (!containers || containers.size === 0) return [...ports];
	return ports.filter((port) => !containers.has(port));
}

/**
 * Subset of `ports` that did not prove free via local bind probe.
 *
 * A quick bind probe (~0.1ms per port) avoids reading `/proc/net/tcp{,6}`
 * (~25ms on Linux) or forking `lsof` (~30ms on macOS) when every asked port
 * binds cleanly. Privileged or otherwise `"unprobeable"` ports stay in the
 * subset so host listener lookup still runs for them (e.g. `:443` squatters).
 * Undefined means the caller may query arbitrary ports later.
 */
function busySubset(
	ports: readonly number[] | undefined,
	probe: (port: number) => BindProbeResult = probePortBind,
): number[] | undefined {
	if (!ports) return undefined;
	return ports.filter((port) => probe(port) !== "free");
}

/**
 * A snapshot read synchronously. Without `containers` it asks Docker alone:
 * any other runtime is read through its async listing, in
 * {@link createPortOwnerSnapshotAsync}.
 */
export function createPortOwnerSnapshot(
	options: SyncPortOwnerOptions & SnapshotOptions = {},
): PortOwnerSnapshot {
	if (options.ports?.length === 0 && !options.listeners && !options.containers)
		return { owner: () => null, isBusy: () => false };

	const containers =
		options.containers ??
		(options.skipContainers ? new Map() : dockerContainerPortOwners());
	const neededPorts = uncoveredPorts(options.ports, containers);
	const ignore =
		options.ignorePids && options.ignorePids.length > 0
			? new Set(options.ignorePids)
			: undefined;

	let linuxInodes = options.linuxInodes;
	const listeners: ListenerSnapshot = (() => {
		if (options.listeners) return options.listeners;
		if (neededPorts?.length === 0) return emptyListenerSnapshot();
		if (linuxInodes !== undefined) return emptyListenerSnapshot();
		const probedPorts = busySubset(neededPorts, options.bindProbe);
		if (probedPorts?.length === 0) return emptyListenerSnapshot();
		linuxInodes = readLinuxListeningInodes(probedPorts);
		return linuxInodes !== undefined
			? emptyListenerSnapshot()
			: readListenerSnapshot(probedPorts);
	})();

	const resolvedPorts = new Set<number>();
	function ensurePortResolved(port: number): void {
		if (!linuxInodes || resolvedPorts.has(port)) return;
		resolvedPorts.add(port);
		const inodes = linuxInodes.get(port);
		if (!inodes || inodes.length === 0) return;
		// Resolve only the relevant inodes on the first busy hit so multiple
		// busy ports still cost at most one `/proc/<pid>/fd` scan.
		const scopedInodes =
			options.ports !== undefined
				? new Map(
						options.ports.flatMap((p) => {
							const list = linuxInodes?.get(p);
							return list ? [[p, list] as const] : [];
						}),
					)
				: linuxInodes;
		const resolved = resolveLinuxInodeOwners(scopedInodes);
		for (const [p, pids] of resolved.pidsByPort) {
			listeners.pidsByPort.set(p, pids);
		}
		for (const [pid, cmd] of resolved.commandByPid) {
			listeners.commandByPid.set(pid, cmd);
		}
		linuxInodes = undefined;
	}

	function pidsFor(port: number): number[] {
		const raw = listeners.pidsByPort.get(port);
		if (!raw || raw.length === 0) return [];
		return ignore ? raw.filter((pid) => !ignore.has(pid)) : raw;
	}

	const cwds = options.cwds ?? new Map<number, string | undefined>();
	const batchSource = options.cwdPorts ?? options.ports;

	let pendingBatch: number[] | undefined =
		batchSource && !linuxInodes
			? [...new Set(batchSource.flatMap((port) => pidsFor(port)))]
			: undefined;

	function cwdFor(pid: number): string | undefined {
		if (cwds.has(pid)) return cwds.get(pid);
		// The first request resolves every pid this snapshot could be asked
		// about, so a run pays one call rather than one per app.
		const batch = pendingBatch?.includes(pid) ? pendingBatch : [pid];
		pendingBatch = undefined;

		const resolved = readProcessCwds(batch);
		for (const candidate of batch) {
			cwds.set(candidate, resolved.get(candidate));
		}

		return cwds.get(pid);
	}

	function owner(port: number): PortOwner | null {
		const container = containers.get(port);
		if (container) return { kind: "container", container };

		ensurePortResolved(port);
		const pids = pidsFor(port);

		const primaryPid = pids[0];
		if (primaryPid === undefined) return null;

		return {
			kind: "process",
			pids,
			command: listeners.commandByPid.get(primaryPid),
			cwd: options.includeCwd !== false ? cwdFor(primaryPid) : undefined,
		};
	}

	return {
		owner,
		isBusy: (port) => {
			if (containers.has(port)) return true;
			ensurePortResolved(port);
			return pidsFor(port).length > 0;
		},
	};
}

/** One cancellable reading per phase; listener and container listings run together. */
export async function createPortOwnerSnapshotAsync(
	options: PortOwnerLookupOptions &
		SnapshotOptions & {
			signal?: AbortSignal;
		} = {},
): Promise<PortOwnerSnapshot> {
	options.signal?.throwIfAborted();
	if (options.ports?.length === 0 && !options.listeners && !options.containers)
		return { owner: () => null, isBusy: () => false };

	const readContainers = async (): Promise<Map<number, PortContainerOwner>> => {
		if (options.containers) return options.containers;
		const runtimes = runtimesToAsk(options);
		const results = await Promise.allSettled(
			runtimes.map(({ owners }) =>
				Promise.resolve().then(() => owners(options.signal)),
			),
		);
		options.signal?.throwIfAborted();

		return mergeContainerOwners(
			runtimes.map(({ name }, index) => {
				const result = results[index];
				return {
					name,
					owners: result?.status === "fulfilled" ? result.value : undefined,
				};
			}),
		);
	};

	// When every asked port is already covered by `containers` or binds freely
	// locally, skip `/proc/net/tcp{,6}` and `lsof` completely.
	const neededPorts = uncoveredPorts(options.ports, options.containers);
	const probedPorts =
		options.listeners === undefined && options.linuxInodes === undefined
			? busySubset(neededPorts, options.bindProbe)
			: neededPorts;
	const skipListeners =
		options.listeners === undefined &&
		options.linuxInodes === undefined &&
		probedPorts?.length === 0;

	if (skipListeners) {
		const containers = await readContainers();
		return createPortOwnerSnapshot({
			...options,
			listeners: emptyListenerSnapshot(),
			containers,
			cwds: options.cwds ?? new Map(),
		});
	}

	// On Linux, read `/proc/net/tcp{,6}` in parallel with containers and keep
	// `/proc/<pid>/fd` scanning lazy so free ports pay 0 fd scans and 0 forks.
	if (!options.listeners && process.platform === "linux") {
		const [linuxInodes, containers] = await Promise.all([
			options.linuxInodes !== undefined
				? Promise.resolve(options.linuxInodes)
				: readLinuxListeningInodesAsync(options.signal, probedPorts),
			readContainers(),
		]);
		if (linuxInodes !== undefined) {
			return createPortOwnerSnapshot({
				...options,
				containers,
				linuxInodes,
			});
		}
		// `/proc/net` unavailable: fall back to `lsof`.
		const listeners = await readListenerSnapshotAsync(
			options.signal,
			probedPorts,
		);
		return finishAsyncSnapshot(options, listeners, containers);
	}

	const [listeners, containers] = await Promise.all([
		options.listeners ?? readListenerSnapshotAsync(options.signal, probedPorts),
		readContainers(),
	]);

	return finishAsyncSnapshot(options, listeners, containers);
}

async function finishAsyncSnapshot(
	options: PortOwnerLookupOptions & SnapshotOptions & { signal?: AbortSignal },
	listeners: ListenerSnapshot,
	containers: Map<number, PortContainerOwner>,
): Promise<PortOwnerSnapshot> {
	// A container holds its port itself, so only process holders need a cwd.
	const cwdScope = options.cwdPorts ?? options.ports;
	const pids = [
		...new Set(
			(cwdScope ?? [...listeners.pidsByPort.keys()]).flatMap((port) =>
				containers.has(port) ? [] : (listeners.pidsByPort.get(port) ?? []),
			),
		),
	];
	const resolved =
		options.cwds ??
		(options.includeCwd === false
			? new Map()
			: await readProcessCwdsAsync(pids, options.signal));
	const cwds = new Map(pids.map((pid) => [pid, resolved.get(pid)]));
	options.signal?.throwIfAborted();

	return createPortOwnerSnapshot({ ...options, listeners, containers, cwds });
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

/**
 * Get the PID of the process using a specific port.
 * Returns null if no process is using the port.
 */
export function getProcessOnPort(port: number): number | null {
	return getListeningPids(port)[0] ?? null;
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
	const { verbose = false, timeout = 5000, runtime, skipContainers } = options;
	const owner = await lookup(port, { runtime, skipContainers });
	if (!owner) return false;

	// The process holding a published port is the runtime's own (Docker
	// Desktop's backend, the `container` forwarder): signalling it takes down
	// every container on the machine, and still not this one.
	if (owner.kind === "container") {
		const project = owner.container.composeProject;
		throw new Error(
			`Port ${port} is held by container ${owner.container.name}${
				project ? ` (project ${project})` : ""
			}, which buncargo does not kill. Stop the run that owns it (\`buncargo stop --all\` in its checkout), or stop the container itself.`,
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

	const isReleased = () => {
		const probe = probePortBind(port);
		if (probe === "free") return true;
		if (probe === "in-use") return false;
		return getListeningPids(port).length === 0;
	};
	const waitReleased = async (budgetMs: number): Promise<boolean> => {
		if (budgetMs <= 0) return isReleased();
		const deadline = Date.now() + budgetMs;
		let delayMs = 10;
		for (;;) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) return isReleased();
			await promiseTimeout(Math.min(delayMs, remaining));
			if (isReleased()) return true;
			delayMs = Math.min(100, delayMs * 2);
		}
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
	for (const pid of getListeningPids(port)) {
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
	const remove = typedSwitch(runtime, {
		docker: () =>
			`Remove it with \`${manualComposeDownCommand(project)}\` (its volumes are kept), or start with \`buncargo dev --replace-stale\`, which does that first.`,
		apple: () =>
			`Start with \`buncargo dev --replace-stale\` to remove it first (its volumes are kept); ${containerRuntimeDisplayName(runtime)} removes containers by id, not a project by name.`,
	});
	return `${what}. ${remove}`;
}

/**
 * A process name with its open parentheses closed. Linux cuts a process name
 * at 15 characters (`next-server (v16.4.5)` reads `next-server (v1`), which
 * left the line around it one parenthesis short; the cut is marked with `…`.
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

		// Checked before the runtime mismatch: its advice, `dev --down` on the
		// other runtime, stops this checkout's current name, not the old one.
		const stale = options.checkout
			? staleStackProject(container, options.checkout)
			: undefined;
		if (stale) {
			const staleRuntime = holder ?? selected ?? "docker";
			return `${base}, ${describeStaleStack(stale, staleRuntime)}`;
		}

		// Name the backend only when it is not the one this run selected.
		// Saying "on Docker" to someone who only has Docker is noise; saying it
		// to someone running Apple is the whole answer. The runtime is a product
		// name rather than an adjective, so it goes after the noun: "Apple
		// container" cannot qualify "container".
		if (selected !== undefined && holder !== undefined && holder !== selected) {
			return `${base}, running on ${containerRuntimeDisplayName(holder)} while this project is configured for ${containerRuntimeDisplayName(selected)}. Stop it with \`buncargo dev --down --runtime=${holder}\`, or set docker.runtime to "${holder}".`;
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
