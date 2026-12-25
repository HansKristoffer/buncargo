import {
	type Dirent,
	lstatSync,
	readdirSync,
	realpathSync,
	rmSync,
	type Stats,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { getErrorMessage, isRecord, isString } from "hanzio";
import type { CheckoutPresence } from "./checkout-presence";
import {
	arrayOf,
	type Guarded,
	isPositiveInteger,
	object,
	optional,
} from "./json-shape";
import { readJsonDocumentSync, writeJsonDocumentSync } from "./registry-file";
import { tempParentsOverride } from "./runtime-flags";
import { getStateDir, isInside } from "./state-paths";

/**
 * Temp folders that belong to one checkout, outside it (an integration's
 * sockets, shims and links under `/tmp`), which `buncargo gc` removes once
 * their checkout is deleted.
 *
 * `gc` runs with no config to ask an integration whose hash-named folder it
 * found, so the integration writes an owner marker into each folder it makes.
 * `gc` finds folders by that marker, one level inside the system's temp folders.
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
	return readJsonDocumentSync(path, isOwnerMarker);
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

/**
 * Mark `path` as `root`'s, for `gc`, writing only when the marker does not say
 * so already. No lock: two checkouts whose hashes collide, starting in the same
 * instant, may leave one root out (accepted: it costs a folder the next start
 * remakes). Never throws: a run that cannot mark its folder still works.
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
			Bun.deepEquals(marker.pidFiles ?? [], input.pidFiles);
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
			if (!isOwnedBy(path, (stats) => stats.isDirectory())) continue;
			const marker = readMarker(path);
			if (marker) dirs.push({ path, ...marker });
		}
	}
	return dirs;
}

export interface TempDirUseProbes {
	isAlive: (pid: number) => boolean;
	/** Whether a Unix socket accepts a connection ({@link socketListening}). */
	listening: (socketPath: string) => Promise<boolean>;
}

/**
 * Whether the folder is in use: a pid file its marker names holds a live pid,
 * or a top-level Unix socket accepts a connection (a dead suite's refuse).
 */
export async function tempDirInUse(
	dir: CheckoutTempDir,
	probes: TempDirUseProbes,
): Promise<boolean> {
	let names: string[];
	try {
		names = readdirSync(dir.path);
	} catch {
		return false;
	}

	const pidPatterns = (dir.pidFiles ?? []).map((glob) => new Bun.Glob(glob));
	for (const name of names) {
		if (!pidPatterns.some((pattern) => pattern.match(name))) continue;
		const pid = pidIn(join(dir.path, name));
		if (pid !== undefined && probes.isAlive(pid)) return true;
	}

	const sockets = names.filter((name) => isSocket(join(dir.path, name)));
	const listening = await Promise.all(
		sockets.map((name) => probes.listening(join(dir.path, name))),
	);
	return listening.includes(true);
}

function isSocket(path: string): boolean {
	try {
		return lstatSync(path).isSocket();
	} catch {
		return false;
	}
}

/** The `pid` a JSON file holds, when it holds one. */
function pidIn(path: string): number | undefined {
	return readJsonDocumentSync(path, (value) =>
		isRecord(value) && isPositiveInteger(value.pid) ? value.pid : undefined,
	);
}

/** Whether the Unix socket at `path` accepts a connection. */
export function socketListening(path: string): Promise<boolean> {
	return new Promise((done) => {
		// Loaded on use, as in `tcp-probe.ts`.
		const socket = process
			.getBuiltinModule("node:net")
			.createConnection({ path });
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
	for (const protectedPath of [...roots, homedir(), getStateDir()]) {
		if (isInside(resolved, resolve(protectedPath))) {
			refuse(`it holds ${protectedPath}`);
		}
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
 * Find every marked folder in `tempParents` and, unless `dryRun`, remove each
 * whose checkouts are all confirmed deleted (`unknown` counts as present), that
 * no live run is rooted in and nothing uses. `liveRoot` is called once, and only
 * when a folder's checkouts are all deleted: a machine with none reads no runs.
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
		const [root] = dir.roots;
		const allDeleted = () =>
			dir.roots.every((each) => input.checkoutPresence(each) === "deleted");
		// Cheapest first: a live checkout's sockets are never connected to.
		if (root === undefined || !allDeleted()) continue;
		live ??= input.liveRoot();
		if (dir.roots.some(await live)) continue;
		if (await tempDirInUse(dir, input.probes)) continue;
		// A checkout may have come back while the sockets were asked.
		if (!allDeleted()) continue;

		const item: TempDirItem = {
			path: dir.path,
			owner: dir.owner,
			root,
			reason: "checkout deleted",
			removed: false,
		};
		items.push(item);
		if (input.dryRun) continue;
		try {
			removeCheckoutTempDir(dir.path, dir.roots, input.tempParents);
			item.removed = true;
		} catch (error) {
			item.error = getErrorMessage(error);
		}
	}
	return items;
}
