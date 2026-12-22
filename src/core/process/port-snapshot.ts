import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { execAsync, runSync } from "./exec";
import { collectProcessTree } from "./signal-tree";

/**
 * One reading of every TCP listener on the machine.
 *
 * Asking per port costs a fork per port and per owner. On macOS a single
 * `lsof` answers every port at once. On Linux we read `/proc/net/tcp{,6}` and
 * `/proc/<pid>/{fd,comm,cwd}` directly, forking nothing and skipping the
 * `/proc/<pid>/fd` scan altogether when none of the asked ports is listening.
 *
 * Everything here degrades to "nothing found" rather than throwing: a machine
 * without `lsof` or `/proc`, or a sandbox that refuses them, must still be
 * able to start a dev environment.
 */

export interface ListenerSnapshot {
	/** Listening pids per host port. */
	pidsByPort: Map<number, number[]>;
	/** Executable name per pid, as `lsof` or `/proc/<pid>/comm` reports it. */
	commandByPid: Map<number, string>;
}

export function emptyListenerSnapshot(): ListenerSnapshot {
	return { pidsByPort: new Map(), commandByPid: new Map() };
}

/** Host port → listening socket inode → owning uid from `/proc/net/tcp{,6}`. */
export type ListeningInodesByPort = Map<number, Map<string, number>>;

export const PROC_TCP_FILES = ["/proc/net/tcp", "/proc/net/tcp6"] as const;

/**
 * Linux tcp and tcp6 use the same columns. Match the requested state (4)
 * before extracting the local hex port (2), uid (8) and inode (10). Horizontal
 * whitespace keeps a truncated row from consuming the next one.
 */
export function* procNetTcpRows(
	content: string,
	state: "0A" | "01",
): Generator<{ port: number; uid: number; inode: string }> {
	const row = new RegExp(
		String.raw`^[ \t]*\d+:[ \t]+[\da-f]+:([\da-f]{4})[ \t]+\S+[ \t]+${state}(?:[ \t]+\S+){3}[ \t]+(\d+)[ \t]+\S+[ \t]+(\d+)(?=\s|$)`,
		"gim",
	);
	for (const [, local, uid, inode] of content.matchAll(row)) {
		const port = Number.parseInt(local, 16);
		if (port > 0) yield { port, uid: Number(uid), inode };
	}
}

/**
 * Parse `/proc/net/tcp` or `/proc/net/tcp6` into `port -> socket inodes` for
 * sockets in `TCP_LISTEN` (`0A`). When `wantPorts` is given, only those ports
 * are kept so callers do not pay to scan `/proc/<pid>/fd` for unrelated apps.
 */
export function parseProcNetTcp(
	content: string,
	wantPorts?: ReadonlySet<number>,
	target: ListeningInodesByPort = new Map(),
): ListeningInodesByPort {
	for (const { port, uid, inode } of procNetTcpRows(content, "0A")) {
		if (inode === "0") continue;
		if (wantPorts && !wantPorts.has(port)) continue;

		const existing = target.get(port);
		if (existing) existing.set(inode, uid);
		else target.set(port, new Map([[inode, uid]]));
	}
	return target;
}

/** One map from both tables; undefined when neither could be read. */
function listeningInodes(
	tables: readonly (string | undefined)[],
	ports: readonly number[] | undefined,
): ListeningInodesByPort | undefined {
	const readable = tables.filter((table) => table !== undefined);
	if (readable.length === 0) return undefined;

	const wanted = ports && new Set(ports);
	const inodesByPort: ListeningInodesByPort = new Map();
	for (const table of readable) parseProcNetTcp(table, wanted, inodesByPort);
	return inodesByPort;
}

/**
 * Read listening `(port -> socket inodes)` from `/proc/net/tcp{,6}` on Linux.
 * Returns `undefined` when `/proc/net` is unavailable so callers fall back to `lsof`.
 */
export function readLinuxListeningInodes(
	ports?: readonly number[],
): ListeningInodesByPort | undefined {
	if (process.platform !== "linux") return undefined;
	if (ports?.length === 0) return new Map();

	const tables = PROC_TCP_FILES.map((file) => {
		try {
			return readFileSync(file, "utf8");
		} catch {
			// IPv6 may be disabled or `/proc/net` restricted.
			return undefined;
		}
	});
	return listeningInodes(tables, ports);
}

/** Async counterpart: reads `/proc/net/tcp` and `/proc/net/tcp6` in parallel. */
export async function readLinuxListeningInodesAsync(
	signal?: AbortSignal,
	ports?: readonly number[],
): Promise<ListeningInodesByPort | undefined> {
	signal?.throwIfAborted();
	if (process.platform !== "linux") return undefined;
	if (ports?.length === 0) return new Map();

	const tables = await Promise.all(
		PROC_TCP_FILES.map((file) =>
			readFile(file, { encoding: "utf8", signal }).catch(() => undefined),
		),
	);
	signal?.throwIfAborted();
	return listeningInodes(tables, ports);
}

/** Every process on this Linux machine; none when `/proc` is unreadable. */
function everyPid(): number[] {
	try {
		return readdirSync("/proc").map(Number).filter(Number.isInteger);
	} catch {
		return [];
	}
}

/**
 * Map a set of listening `(port -> socket inodes)` to their owning pids and
 * executable names. The trees of `likelyPids` are looked through first: only a
 * socket none of them holds takes reading every process, which on a busy
 * machine is 200 ms.
 */
export function resolveLinuxInodeOwners(
	inodesByPort: ListeningInodesByPort,
	likelyPids: readonly number[] = [],
): ListenerSnapshot {
	// A non-root process can only read `/proc/<pid>/fd` for its own UID, so
	// sockets owned by other users (root daemons, sshd, Docker) never match
	// any readable FD and need not trigger a `/proc` walk.
	const currentUid = process.getuid?.();
	const filterUid =
		currentUid !== undefined && currentUid !== 0 ? currentUid : undefined;

	const portsByInode = new Map<string, number[]>();
	for (const [port, inodes] of inodesByPort) {
		for (const [inode, uid] of inodes) {
			if (filterUid !== undefined && uid !== filterUid) continue;
			const list = portsByInode.get(inode);
			if (!list) portsByInode.set(inode, [port]);
			else if (!list.includes(port)) list.push(port);
		}
	}
	if (portsByInode.size === 0) return emptyListenerSnapshot();

	const likely = socketHolders(
		portsByInode,
		likelyPids.flatMap(collectProcessTree),
	);
	return likely.found.size === portsByInode.size
		? likely.snapshot
		: socketHolders(portsByInode, everyPid()).snapshot;
}

/** Which of `pids` hold the sockets, by `/proc/<pid>/fd`, and the sockets they hold. */
function socketHolders(
	portsByInode: ReadonlyMap<string, readonly number[]>,
	pids: readonly number[],
) {
	const snapshot = emptyListenerSnapshot();
	const found = new Set<string>();
	for (const pid of pids) {
		let fds: string[];
		try {
			fds = readdirSync(`/proc/${pid}/fd`);
		} catch {
			// Another user's process, or exited mid-scan.
			continue;
		}

		let matched = false;
		for (const fd of fds) {
			let link: string;
			try {
				link = readlinkSync(`/proc/${pid}/fd/${fd}`);
			} catch {
				continue;
			}
			if (!link.startsWith("socket:[")) continue;
			const inode = link.slice(8, -1);
			const ports = portsByInode.get(inode);
			if (!ports) continue;

			matched = true;
			found.add(inode);
			for (const port of ports) {
				const list = snapshot.pidsByPort.get(port);
				if (!list) snapshot.pidsByPort.set(port, [pid]);
				else if (!list.includes(pid)) list.push(pid);
			}
		}

		if (matched) {
			try {
				const comm = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
				if (comm) snapshot.commandByPid.set(pid, comm);
			} catch {
				// Exited after matching; pid is still recorded.
			}
		}
	}

	return { snapshot, found };
}

/**
 * Host port from an `lsof` name field (`*:3000`, `127.0.0.1:5432`,
 * `[::1]:5173`): the last colon is the port separator in all three, so an
 * IPv6 address needs no unwrapping.
 */
function portFromLsofName(name: string): number | undefined {
	const colon = name.lastIndexOf(":");
	if (colon === -1) return undefined;
	const port = Number.parseInt(name.slice(colon + 1), 10);
	return Number.isInteger(port) && port > 0 ? port : undefined;
}

/** The pid of an `lsof` `p` field, or undefined for one that is not a pid. */
function pidFromLsofField(value: string): number | undefined {
	const pid = Number.parseInt(value, 10);
	return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

/**
 * Parse `lsof -F pcn` output.
 *
 * The format is a stream of one-letter-prefixed lines: `p` opens a process
 * block, `c` names it, and each `n` is one of its files, here one listening
 * socket, because the caller filtered on `-sTCP:LISTEN`.
 */
function parseListenerSnapshot(output: string): ListenerSnapshot {
	const snapshot = emptyListenerSnapshot();
	let pid: number | undefined;

	for (const line of output.split("\n")) {
		const field = line[0];
		const value = line.slice(1);
		if (field === "p") {
			pid = pidFromLsofField(value);
			continue;
		}
		if (pid === undefined) continue;

		if (field === "c") {
			snapshot.commandByPid.set(pid, value.trim());
			continue;
		}
		if (field !== "n") continue;

		const port = portFromLsofName(value.trim());
		if (port === undefined) continue;
		const existing = snapshot.pidsByPort.get(port);
		if (!existing) {
			snapshot.pidsByPort.set(port, [pid]);
		} else if (!existing.includes(pid)) {
			// A server bound to both loopback families is two sockets, one pid.
			existing.push(pid);
		}
	}

	return snapshot;
}

/** Parse `lsof -d cwd -F pn` output into `pid -> working directory`. */
function parseProcessCwds(output: string): Map<number, string> {
	const cwds = new Map<number, string>();
	let pid: number | undefined;

	for (const line of output.split("\n")) {
		const field = line[0];
		const value = line.slice(1);
		if (field === "p") {
			pid = pidFromLsofField(value);
			continue;
		}
		if (field === "n" && pid !== undefined) {
			const cwd = value.trim();
			if (cwd) cwds.set(pid, cwd);
		}
	}

	return cwds;
}

/** `lsof` for the TCP listeners on `ports`, or on every port. */
function lsofListenersArgv(ports?: readonly number[]): string[] {
	const tcp = ports ? `-iTCP:${ports.join(",")}` : "-iTCP";
	return ["lsof", "-nP", tcp, "-sTCP:LISTEN", "-Fpcn"];
}
const LSOF_TIMEOUT_MS = 5000;
/** `lsof` output past this is cut off. */
const LSOF_MAX_BYTES = 1024 * 1024;

function lsofCwdArgv(pids: readonly number[]): string[] {
	return ["lsof", "-a", "-p", pids.join(","), "-d", "cwd", "-Fpn"];
}

/**
 * What `lsof` printed. It exits non-zero when nothing matched, having still
 * written what it found: an empty stdout and a real failure are the same to us.
 */
function lsofSync(argv: readonly string[]): string {
	return runSync(argv, {
		timeoutMs: LSOF_TIMEOUT_MS,
		maxBufferBytes: LSOF_MAX_BYTES,
	}).stdout;
}

/** {@link lsofSync}, cancellable. */
async function lsofAsync(
	argv: readonly string[],
	signal?: AbortSignal,
): Promise<string> {
	const result = await execAsync(
		argv,
		process.cwd(),
		{},
		{
			timeoutMs: LSOF_TIMEOUT_MS,
			killGraceMs: 0,
			maxBufferBytes: LSOF_MAX_BYTES,
			throwOnError: false,
			signal,
		},
	);
	// Resolved, not rejected, on abort: a cut-off reading is no snapshot.
	signal?.throwIfAborted();
	return result.stdout;
}

/** Every TCP listener on this machine (or those on `ports`), in one reading. */
export function readListenerSnapshot(
	ports?: readonly number[],
): ListenerSnapshot {
	if (ports?.length === 0) return emptyListenerSnapshot();
	const linux = readLinuxListeningInodes(ports);
	if (linux !== undefined) return resolveLinuxInodeOwners(linux);

	return parseListenerSnapshot(lsofSync(lsofListenersArgv(ports)));
}

/**
 * Working directories for a set of pids, in one call.
 *
 * Only asked for the handful of processes that turned out to hold a port this
 * run cares about. The cwd is what separates an orphan of this repo, which is
 * killed, from a stranger's process, which is not.
 */
export function readProcessCwds(pids: number[]): Map<number, string> {
	if (pids.length === 0) return new Map();
	if (process.platform === "linux") {
		const cwds = new Map<number, string>();
		for (const pid of pids) {
			try {
				const cwd = readlinkSync(`/proc/${pid}/cwd`);
				if (cwd) cwds.set(pid, cwd);
			} catch {
				// Process exited or belongs to another user.
			}
		}
		return cwds;
	}

	return parseProcessCwds(lsofSync(lsofCwdArgv(pids)));
}

export async function readListenerSnapshotAsync(
	signal?: AbortSignal,
	ports?: readonly number[],
): Promise<ListenerSnapshot> {
	signal?.throwIfAborted();
	if (ports?.length === 0) return emptyListenerSnapshot();

	const linux = await readLinuxListeningInodesAsync(signal, ports);
	if (linux !== undefined) {
		signal?.throwIfAborted();
		return resolveLinuxInodeOwners(linux);
	}

	return parseListenerSnapshot(
		await lsofAsync(lsofListenersArgv(ports), signal),
	);
}

export async function readProcessCwdsAsync(
	pids: number[],
	signal?: AbortSignal,
): Promise<Map<number, string>> {
	signal?.throwIfAborted();
	if (pids.length === 0) return new Map();
	// Links in `/proc` are read faster than a promise each would be scheduled.
	if (process.platform === "linux") return readProcessCwds(pids);

	return parseProcessCwds(await lsofAsync(lsofCwdArgv(pids), signal));
}
