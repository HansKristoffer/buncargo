import {
	type Dirent,
	lstatSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	type Stats,
} from "node:fs";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { isRecord, isString, safeJsonParse } from "hanzio";
import type { CheckoutPresence } from "./checkout-presence";
import { arrayOf, type Guarded, object, optional } from "./json-shape";
import { readJsonDocumentSync, writeJsonDocumentSync } from "./registry-file";
import { tempParentsOverride } from "./runtime-flags";
import { getStateDir } from "./state-paths";

/**
 * Temp folders that belong to one checkout, outside it (an integration's
 * sockets, shims and links under `/tmp`), which `buncargo gc` removes once
 * their checkout is deleted.
 *
 * Such a folder is named by a hash, and `gc` runs with no config to ask an
 * integration, so the folder says whose it is: the integration writes an
 * owner marker into it when it makes it, and `gc` finds folders by their
 * marker, one level inside the system's temp folders. Removing the folder
 * forgets it. Core knows nothing about what is inside beyond the generic
 * signs of use below.
 */

/** The owner marker's file name, inside the folder it describes. */
const OWNER_MARKER = ".buncargo-owner.json";

const isOwnerMarker = object({
	/** The integration that made it (`firebase`). */
	owner: isString,
	/** Checkouts using it: more than one only when two hashes collide. */
	roots: arrayOf(isString),
	/**
	 * Top-level file names (globs) holding JSON with a `pid`: a live
	 * pid in one means the folder is in use.
	 */
	pidFiles: optional(arrayOf(isString)),
});
type OwnerMarker = Guarded<typeof isOwnerMarker>;

export interface CheckoutTempDir extends OwnerMarker {
	path: string;
}

/** Larger than any marker: a bigger file is not one. */
const MAX_MARKER_BYTES = 64 * 1024;

/**
 * The folder's marker, when it is a small regular file this user owns:
 * never through a link, and never a FIFO or device that would hang or
 * flood the read (anyone can write into `/tmp`).
 */
function readMarker(dir: string): OwnerMarker | undefined {
	const path = join(dir, OWNER_MARKER);
	const isMarkerFile = (stats: Stats) =>
		stats.isFile() && stats.size <= MAX_MARKER_BYTES;
	if (!isOwnedBy(path, isMarkerFile)) return undefined;
	return readJsonDocumentSync(path, (value) =>
		isOwnerMarker(value) ? value : undefined,
	);
}

/** Whether `path` itself (not what a link names) passes `kind` and is this user's. */
function isOwnedBy(path: string, kind: (stats: Stats) => boolean): boolean {
	let stats: Stats;
	try {
		stats = lstatSync(path);
	} catch {
		return false;
	}
	const uid = process.getuid?.();
	return kind(stats) && (uid === undefined || stats.uid === uid);
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((item, index) => item === b[index]);
}

/**
 * Mark `path` as `root`'s, for `gc`. Reads first and writes only when the
 * marker is missing or does not list `root` and `pidFiles`, so a start that
 * marked it already costs one small read. No lock: two checkouts whose
 * hashes collide, starting in the same instant, may leave one root out,
 * and then only a listening socket keeps the folder from `gc` (accepted:
 * it costs a folder the next start remakes). Never throws: a run that
 * cannot mark its folder still works.
 */
export function markCheckoutTempDir(input: {
	path: string;
	root: string;
	owner: string;
	pidFiles: readonly string[];
}): void {
	try {
		const marker = readMarker(input.path);
		const current =
			marker?.owner === input.owner &&
			marker.roots.includes(input.root) &&
			sameList(marker.pidFiles ?? [], input.pidFiles);
		if (current) return;
		const roots =
			marker?.owner === input.owner
				? [...marker.roots, input.root]
				: [input.root];
		writeJsonDocumentSync(join(input.path, OWNER_MARKER), {
			owner: input.owner,
			roots,
			...(input.pidFiles.length > 0 ? { pidFiles: [...input.pidFiles] } : {}),
		});
	} catch {
		// Best effort, like every other status write of a run.
	}
}

/**
 * Where an integration's temp folders live: `tmpdir()`, else `/tmp`
 * (`/private/tmp` on macOS), or what `BUNCARGO_TEMP_PARENTS` names.
 */
export function systemTempParents(): string[] {
	return tempParentsOverride() ?? [tmpdir(), "/tmp", "/private/tmp"];
}

/**
 * Every marked folder directly inside `parents`, each parent read once
 * however many spellings name it (macOS `/tmp` is `/private/tmp`). A folder
 * that is a link or another user's, or whose marker is missing, unreadable
 * or not a small regular file of this user's, is not one.
 */
export function findCheckoutTempDirs(
	parents: readonly string[],
): CheckoutTempDir[] {
	const seen = new Set<string>();
	const dirs: CheckoutTempDir[] = [];
	for (const parent of parents) {
		const real = withRealPath(parent).at(-1) ?? parent;
		if (seen.has(real)) continue;
		seen.add(real);

		let entries: Dirent[];
		try {
			entries = readdirSync(parent, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const path = join(resolve(parent), entry.name);
			// Another user's folder is never a candidate, whatever it says.
			if (!isOwnedBy(path, (stats) => stats.isDirectory())) continue;
			const marker = readMarker(path);
			if (marker) dirs.push({ path, ...marker });
		}
	}
	return dirs;
}

export type TempDirVerdict =
	| { kind: "remove"; root: string; reason: string }
	| { kind: "keep"; reason: string };

/**
 * What `gc` does with one folder, pure. It goes only when it names at least
 * one checkout and every one is confirmed deleted (`unknown` counts as
 * present, as everywhere else), no live run is rooted there, and nothing in
 * it is in use.
 */
export function decideTempDir(input: {
	dir: CheckoutTempDir;
	checkoutPresence: (root: string) => CheckoutPresence;
	liveRoot: (root: string) => boolean;
	inUse: string | undefined;
}): TempDirVerdict {
	const { dir } = input;
	const [first] = dir.roots;
	if (first === undefined) {
		return { kind: "keep", reason: "its marker names no checkout" };
	}
	const kept = dir.roots.find(
		(root) => input.checkoutPresence(root) !== "deleted",
	);
	if (kept !== undefined) return { kind: "keep", reason: `${kept} exists` };
	const live = dir.roots.find(input.liveRoot);
	if (live !== undefined) {
		return { kind: "keep", reason: `a run of ${live} is live` };
	}
	if (input.inUse !== undefined) return { kind: "keep", reason: input.inUse };
	return { kind: "remove", root: first, reason: "checkout deleted" };
}

export interface TempDirUseProbes {
	isAlive: (pid: number) => boolean;
	/** Whether a Unix socket accepts a connection ({@link socketListening}). */
	listening: (socketPath: string) => Promise<boolean>;
}

/**
 * Why the folder is in use, or `undefined`: a pid file its marker names
 * holding a live pid, or a top-level Unix socket that accepts a connection
 * (a listener the suite still holds; a dead suite's sockets refuse). Its
 * sockets are asked all at once.
 */
export async function tempDirInUse(
	dir: CheckoutTempDir,
	probes: TempDirUseProbes,
): Promise<string | undefined> {
	let names: string[];
	try {
		names = readdirSync(dir.path);
	} catch {
		return undefined;
	}

	const pidPatterns = (dir.pidFiles ?? []).map((glob) => new Bun.Glob(glob));
	for (const name of names) {
		if (!pidPatterns.some((pattern) => pattern.match(name))) continue;
		const pid = pidIn(join(dir.path, name));
		if (pid !== undefined && probes.isAlive(pid)) {
			return `${name} names live pid ${pid}`;
		}
	}

	const sockets = names.filter((name) => isSocket(join(dir.path, name)));
	const listening = await Promise.all(
		sockets.map((name) => probes.listening(join(dir.path, name))),
	);
	const busy = sockets.find((_, index) => listening[index]);
	return busy === undefined ? undefined : `${busy} is listening`;
}

function isSocket(path: string): boolean {
	try {
		return lstatSync(path).isSocket();
	} catch {
		return false;
	}
}

function pidIn(path: string): number | undefined {
	let content: string;
	try {
		content = readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
	const parsed = safeJsonParse(content);
	const pid = parsed.ok && isRecord(parsed.data) ? parsed.data.pid : undefined;
	return typeof pid === "number" && Number.isInteger(pid) && pid > 0
		? pid
		: undefined;
}

/** Whether the Unix socket at `path` accepts a connection. */
export function socketListening(path: string): Promise<boolean> {
	return new Promise((done) => {
		const socket = createConnection({ path });
		const finish = (listening: boolean) => {
			clearTimeout(timer);
			socket.destroy();
			done(listening);
		};
		// A listener accepts at once; a stale socket refuses at once. Anything
		// slower is busy, which counts as in use.
		const timer = setTimeout(() => finish(true), 500);
		socket.once("connect", () => finish(true));
		socket.once("error", () => finish(false));
	});
}

/**
 * Remove a marked folder without following links: a link (the folder
 * itself, or anything inside, such as a `project` link to the checkout) is
 * unlinked, never entered. Refuses anything that cannot be a temp folder: a
 * short path, one not directly in `tempParents`, one holding a checkout it
 * served, the home or state directory, or something not a directory or
 * link this user owns.
 */
export function removeCheckoutTempDir(
	path: string,
	roots: readonly string[],
	tempParents: readonly string[],
): void {
	const refuse = (why: string): never => {
		throw new Error(`refusing to remove ${path}: ${why}`);
	};
	if (!isAbsolute(path) || basename(path).length < 4) {
		refuse("not a temp folder path");
	}
	const resolved = resolve(path);
	// An allow-list, not only the deny-list below: a hand-written marker
	// must never take a folder outside the temp folders.
	const parent = dirname(resolved);
	const allowed = new Set(tempParents.flatMap(withRealPath));
	if (!withRealPath(parent).some((candidate) => allowed.has(candidate))) {
		refuse("not directly in a system temp folder");
	}
	if (resolved.split(sep).filter(Boolean).length < 2) {
		refuse("not a temp folder path");
	}
	const holds = (other: string) => {
		const inner = relative(resolved, resolve(other));
		return inner === "" || (!inner.startsWith("..") && !isAbsolute(inner));
	};
	for (const protectedPath of [...roots, homedir(), getStateDir()]) {
		if (holds(protectedPath)) refuse(`it holds ${protectedPath}`);
	}
	let stats: Stats;
	try {
		stats = lstatSync(resolved);
	} catch {
		return;
	}
	if (!stats.isDirectory() && !stats.isSymbolicLink()) {
		refuse("not a directory");
	}
	const uid = process.getuid?.();
	if (uid !== undefined && stats.uid !== uid) refuse("owned by another user");
	rmSync(resolved, { recursive: true, force: true });
}

/** A path and what it resolves to (macOS `/tmp` is `/private/tmp`). */
function withRealPath(path: string): string[] {
	const resolved = resolve(path);
	try {
		return [resolved, realpathSync(resolved)];
	} catch {
		return [resolved];
	}
}

export interface TempDirItem {
	path: string;
	owner: string;
	root: string;
	reason: string;
	removed: boolean;
	error?: string;
}

/**
 * Find every marked folder in `tempParents`, decide it, and unless `dryRun`
 * remove what goes. Each folder is decided right before it is removed, from
 * a fresh look at its checkouts. `liveRoot` is called once, and only when a
 * folder's checkouts are all deleted, so a machine with none reads no runs.
 */
export async function cleanCheckoutTempDirs(input: {
	dryRun: boolean;
	tempParents: readonly string[];
	checkoutPresence: (root: string) => CheckoutPresence;
	liveRoot: () => Promise<(root: string) => boolean>;
	probes: TempDirUseProbes;
}): Promise<TempDirItem[]> {
	const items: TempDirItem[] = [];
	let live: Promise<(root: string) => boolean> | undefined;
	for (const dir of findCheckoutTempDirs(input.tempParents)) {
		const facts = { dir, checkoutPresence: input.checkoutPresence };
		// Cheapest first: runs are read only once a folder's checkouts are
		// gone, and a live checkout's sockets are never connected to.
		const allDeleted =
			dir.roots.length > 0 &&
			dir.roots.every((root) => input.checkoutPresence(root) === "deleted");
		if (!allDeleted) continue;
		live ??= input.liveRoot();
		const liveRoot = await live;
		const byRuns = decideTempDir({ ...facts, liveRoot, inUse: undefined });
		if (byRuns.kind !== "remove") continue;
		const verdict = decideTempDir({
			...facts,
			liveRoot,
			inUse: await tempDirInUse(dir, input.probes),
		});
		if (verdict.kind !== "remove") continue;

		const item: TempDirItem = {
			path: dir.path,
			owner: dir.owner,
			root: verdict.root,
			reason: verdict.reason,
			removed: false,
		};
		items.push(item);
		if (input.dryRun) continue;
		try {
			removeCheckoutTempDir(dir.path, dir.roots, input.tempParents);
			item.removed = true;
		} catch (error) {
			item.error = error instanceof Error ? error.message : String(error);
		}
	}
	return items;
}
