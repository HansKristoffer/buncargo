import {
	lstatSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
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
import { withFileLock } from "./file-lock";
import {
	arrayOf,
	type Guarded,
	isFiniteNumber,
	object,
	optional,
	recordOf,
	refine,
} from "./json-shape";
import { readJsonDocumentSync, writeJsonDocument } from "./registry-file";
import { getStateDir, stateFilePath } from "./state-paths";

/**
 * Temp folders that belong to one checkout, outside it (an integration's
 * sockets, shims and links under `/tmp`), kept in `~/.buncargo/temp-dirs.json`
 * so `buncargo gc` can remove them once their checkout is deleted.
 *
 * Such a folder is named by a hash, so nothing on disk says whose it is, and
 * `gc` runs with no config to ask an integration. The integration records the
 * folder when it makes it; core knows nothing about what is inside beyond the
 * generic signs of use below.
 */

const TEMP_DIRS_VERSION = 1;
const TEMP_DIRS_FILE = "temp-dirs.json";

const isTempDirRecord = object({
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
type TempDirRecord = Guarded<typeof isTempDirRecord>;

const isTempDirsFile = object({
	version: refine(isFiniteNumber, (version) => version === TEMP_DIRS_VERSION),
	dirs: recordOf(isTempDirRecord),
});

export interface CheckoutTempDir extends TempDirRecord {
	path: string;
}

function tempDirsPath(): string {
	return stateFilePath(TEMP_DIRS_FILE);
}

function readRecords(): Record<string, TempDirRecord> {
	return (
		readJsonDocumentSync(tempDirsPath(), (value) =>
			isTempDirsFile(value) ? value : undefined,
		)?.dirs ?? {}
	);
}

/** Every registered folder; an unreadable file reads as none. */
export function readCheckoutTempDirs(): CheckoutTempDir[] {
	return Object.entries(readRecords()).map(([path, record]) => ({
		path,
		...record,
	}));
}

/**
 * Record `path` as `root`'s temp folder. Reads first and writes only when
 * something is new, so a start that already registered it costs one small
 * read. Never throws: a run that cannot record its folder still works.
 */
export async function registerCheckoutTempDir(input: {
	path: string;
	root: string;
	owner: string;
	pidFiles?: readonly string[];
}): Promise<void> {
	const path = resolve(input.path);
	const isCurrent = (record: TempDirRecord | undefined): boolean =>
		record !== undefined &&
		record.owner === input.owner &&
		record.roots.includes(input.root) &&
		sameList(record.pidFiles ?? [], input.pidFiles ?? []);
	try {
		if (isCurrent(readRecords()[path])) return;
		const file = tempDirsPath();
		await withFileLock(file, async () => {
			const dirs = readRecords();
			const record = dirs[path];
			if (isCurrent(record)) return;
			const roots = record?.roots.includes(input.root)
				? record.roots
				: [...(record?.roots ?? []), input.root];
			dirs[path] = {
				owner: input.owner,
				roots,
				...(input.pidFiles?.length ? { pidFiles: [...input.pidFiles] } : {}),
			};
			await writeJsonDocument(file, { version: TEMP_DIRS_VERSION, dirs });
		});
	} catch {
		// Best effort, like every other status write of a run.
	}
}

/** Forget `paths` (removed, or gone with their checkouts). */
async function forgetCheckoutTempDirs(paths: readonly string[]): Promise<void> {
	if (paths.length === 0) return;
	const file = tempDirsPath();
	await withFileLock(file, async () => {
		const dirs = readRecords();
		for (const path of paths) delete dirs[path];
		await writeJsonDocument(file, { version: TEMP_DIRS_VERSION, dirs });
	});
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((item, index) => item === b[index]);
}

export type TempDirVerdict =
	| { kind: "remove"; root: string; reason: string }
	| { kind: "keep"; reason: string }
	| { kind: "forget"; reason: string };

/**
 * What `gc` does with one folder, pure. It goes only when every checkout
 * that registered it is confirmed deleted (`unknown` counts as present, as
 * everywhere else), no live run is rooted there, and nothing in it is in
 * use. One already gone is only forgotten.
 */
export function decideTempDir(input: {
	dir: CheckoutTempDir;
	exists: boolean;
	checkoutPresence: (root: string) => CheckoutPresence;
	liveRoot: (root: string) => boolean;
	inUse: string | undefined;
}): TempDirVerdict {
	const { dir } = input;
	const kept = dir.roots.find(
		(root) => input.checkoutPresence(root) !== "deleted",
	);
	if (kept !== undefined) return { kind: "keep", reason: `${kept} exists` };
	const live = dir.roots.find(input.liveRoot);
	if (live !== undefined) {
		return { kind: "keep", reason: `a run of ${live} is live` };
	}
	if (!input.exists) return { kind: "forget", reason: "already gone" };
	if (input.inUse !== undefined) return { kind: "keep", reason: input.inUse };
	return {
		kind: "remove",
		root: dir.roots[0] ?? "",
		reason: "checkout deleted",
	};
}

export interface TempDirUseProbes {
	isAlive: (pid: number) => boolean;
	/** Whether a Unix socket accepts a connection. */
	listening?: (socketPath: string) => Promise<boolean>;
}

/**
 * Why the folder is in use, or `undefined`: a registered pid file naming a
 * live pid, or a top-level Unix socket that accepts a connection (a listener
 * the suite still holds; a dead suite's sockets refuse).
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
	const listening = probes.listening ?? socketListening;
	for (const name of names) {
		const path = join(dir.path, name);
		if (pidPatterns.some((pattern) => pattern.match(name))) {
			const pid = pidIn(path);
			if (pid !== undefined && probes.isAlive(pid)) {
				return `${name} names live pid ${pid}`;
			}
		}
		let isSocket = false;
		try {
			isSocket = lstatSync(path).isSocket();
		} catch {
			continue;
		}
		if (isSocket && (await listening(path))) return `${name} is listening`;
	}
	return undefined;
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

function socketListening(path: string): Promise<boolean> {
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
 * Remove a registered folder without following links: a link (the folder
 * itself, or anything inside, such as a `project` link to the checkout) is
 * unlinked, never entered. Refuses anything that cannot be a temp folder: a
 * short path, one outside the system's temp folders, one holding a checkout
 * it served, the home or state directory, or something not a directory or
 * link this user owns.
 */
export function removeCheckoutTempDir(
	path: string,
	roots: readonly string[] = [],
	tempParents: readonly string[] = systemTempParents(),
): void {
	const refuse = (why: string): never => {
		throw new Error(`refusing to remove ${path}: ${why}`);
	};
	if (!isAbsolute(path) || basename(path).length < 4) {
		refuse("not a temp folder path");
	}
	const resolved = resolve(path);
	// An allow-list, not only the deny-list below: a corrupt or hand-edited
	// record must never name a folder outside the temp folders.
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
	let stats: ReturnType<typeof lstatSync>;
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

/** Where an integration's temp folders live: `tmpdir()`, else `/tmp`. */
function systemTempParents(): string[] {
	return [tmpdir(), "/tmp", "/private/tmp"];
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
 * Decide every registered folder and, unless `dryRun`, remove what goes and
 * forget it (and folders already gone with their checkouts). Each folder is
 * decided right before it is removed, from a fresh look at its checkouts.
 */
export async function cleanCheckoutTempDirs(input: {
	dryRun: boolean;
	checkoutPresence: (root: string) => CheckoutPresence;
	liveRoot: (root: string) => boolean;
	probes: TempDirUseProbes;
	/** Where a removable folder may sit. Default: the system's temp folders. */
	tempParents?: readonly string[];
}): Promise<TempDirItem[]> {
	const items: TempDirItem[] = [];
	const forget: string[] = [];
	for (const dir of readCheckoutTempDirs()) {
		const facts = {
			dir,
			exists: pathExists(dir.path),
			checkoutPresence: input.checkoutPresence,
			liveRoot: input.liveRoot,
		};
		let verdict = decideTempDir({ ...facts, inUse: undefined });
		// Probed only when nothing else keeps it: a live checkout's sockets
		// are never connected to.
		if (verdict.kind === "remove") {
			verdict = decideTempDir({
				...facts,
				inUse: await tempDirInUse(dir, input.probes),
			});
		}
		if (verdict.kind === "forget") {
			forget.push(dir.path);
			continue;
		}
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
			forget.push(dir.path);
		} catch (error) {
			item.error = error instanceof Error ? error.message : String(error);
		}
	}
	if (!input.dryRun) {
		await forgetCheckoutTempDirs(forget).catch(() => {});
	}
	return items;
}

function pathExists(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}
