import {
	chmodSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import {
	chmod,
	mkdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { dirname } from "node:path";
import { getErrorMessage, isRecord, safeJsonParse } from "hanzio";
import type { TaggedError } from "./errors";
import type { Guard } from "./json-shape";

/**
 * buncargo's persisted state files, and the atomic writer every other
 * replaced-in-place file shares. Writes land through a temp file and a rename
 * because these files have concurrent readers, which a truncating write would
 * show an empty file. Serializing writers is `withFileLock`'s.
 */

function tempPathFor(path: string): string {
	return `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
}

function serialize(document: unknown): string {
	return `${JSON.stringify(document, null, 2)}\n`;
}

/** Narrow parsed JSON to `T`, or return `undefined` to treat the file as absent. */
export type JsonValidator<T> = (value: unknown) => T | undefined;

/** A {@link JsonValidator}, or a guard whose value is the document as it is. */
type JsonCheck<T> = Guard<T> | JsonValidator<T>;

function parse<T>(raw: string, check: JsonCheck<T>): T | undefined {
	const value: unknown = JSON.parse(raw);
	const result = check(value);
	if (typeof result !== "boolean") return result;
	return result ? (value as T) : undefined;
}

/** The file through `check`, or undefined when it is missing or does not pass. */
export function readJsonDocumentSync<T>(
	path: string,
	check: Guard<T>,
): T | undefined;
export function readJsonDocumentSync<T>(
	path: string,
	check: JsonValidator<T>,
): T | undefined;
export function readJsonDocumentSync<T>(
	path: string,
	check: JsonCheck<T>,
): T | undefined {
	try {
		return parse(readFileSync(path, "utf-8"), check);
	} catch {
		return undefined;
	}
}

/** {@link readJsonDocumentSync}, reading asynchronously. */
export async function readJsonDocument<T>(
	path: string,
	check: Guard<T>,
): Promise<T | undefined>;
export async function readJsonDocument<T>(
	path: string,
	check: JsonValidator<T>,
): Promise<T | undefined>;
export async function readJsonDocument<T>(
	path: string,
	check: JsonCheck<T>,
): Promise<T | undefined> {
	try {
		return parse(await readFile(path, "utf-8"), check);
	} catch {
		return undefined;
	}
}

interface WriteFileOptions {
	/** Runs after the rename; a root-run daemon hands the file back to the user here. */
	afterWrite?: (path: string) => void;
	/** Exact permission bits, applied past the umask. */
	mode?: number;
	/** Mode for a parent directory this write creates. */
	dirMode?: number;
}

/**
 * Write `data` through a unique temp file and a rename, the one way buncargo
 * replaces a file other processes may be reading. Without `mode` a new file
 * gets the umask's default.
 */
export function writeFileAtomicSync(
	path: string,
	data: string | Uint8Array,
	options: WriteFileOptions = {},
): void {
	mkdirSync(dirname(path), { recursive: true, mode: options.dirMode });
	const temp = tempPathFor(path);
	try {
		writeFileSync(temp, data, { mode: options.mode, flag: "wx" });
		// The umask narrows the mode `writeFileSync` creates with.
		if (options.mode !== undefined) chmodSync(temp, options.mode);
		renameSync(temp, path);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
	options.afterWrite?.(path);
}

export function writeJsonDocumentSync(
	path: string,
	document: unknown,
	options: Pick<WriteFileOptions, "afterWrite"> = {},
): void {
	writeFileAtomicSync(path, serialize(document), {
		afterWrite: options.afterWrite,
		mode: 0o600,
	});
}

export async function writeJsonDocument(
	path: string,
	document: unknown,
	options: Pick<WriteFileOptions, "afterWrite"> = {},
): Promise<void> {
	await writeFileAtomic(path, serialize(document), {
		afterWrite: options.afterWrite,
		mode: 0o600,
	});
}

/** Whether a filesystem call failed because the file does not exist. */
export function isMissingFile(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** A file's text, or undefined when there is no such file. */
export async function readIfPresent(path: string): Promise<string | undefined> {
	try {
		return await readFile(path, "utf-8");
	} catch (error) {
		if (isMissingFile(error)) return undefined;
		throw error;
	}
}

/** The file's permission bits, or undefined when it does not exist. */
async function existingMode(path: string): Promise<number | undefined> {
	try {
		return (await stat(path)).mode & 0o777;
	} catch (error) {
		if (isMissingFile(error)) return undefined;
		throw error;
	}
}

/**
 * Write `text` through a temp file and a rename. Without `mode` the file keeps
 * the mode it has (a `0600` dotenv stays `0600`); a new one is `0600`.
 */
export async function writeFileAtomic(
	path: string,
	text: string,
	options: Omit<WriteFileOptions, "dirMode"> = {},
): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const mode = options.mode ?? (await existingMode(path)) ?? 0o600;
	const temp = tempPathFor(path);
	try {
		await writeFile(temp, text, { encoding: "utf-8", mode, flag: "wx" });
		// The umask narrows the mode `writeFile` creates with.
		await chmod(temp, mode);
		await rename(temp, path);
	} catch (error) {
		await rm(temp, { force: true }).catch(() => {});
		throw error;
	}
	options.afterWrite?.(path);
}

/**
 * Parsed JSON, refusing a newer version of a `{ version }` document: an older
 * buncargo must not overwrite state it cannot read. Undefined when it does not
 * parse.
 */
function parseVersioned(path: string, raw: string, version: number): unknown {
	const parsed = safeJsonParse(raw);
	if (!parsed.ok) return undefined;
	const value = parsed.data;
	if (
		isRecord(value) &&
		typeof value.version === "number" &&
		value.version > version
	) {
		throw new StateFileVersionError(path, value.version, version);
	}
	return value;
}

/**
 * A `{ version }` state file read strictly, for a read-modify-write: only a
 * missing file is undefined. A newer version throws
 * {@link StateFileVersionError}; an unreadable file, or one `validate`
 * rejects, throws {@link StateFileUnreadableError} (with `invalid` as the
 * reason for the latter), so the write never replaces state it could not read.
 */
export function readJsonDocumentStrictSync<T>(
	path: string,
	options: { version: number; validate: JsonValidator<T>; invalid: string },
): T | undefined {
	let raw: string;
	try {
		raw = readFileSync(path, "utf-8");
	} catch (error) {
		if (isMissingFile(error)) return undefined;
		throw new StateFileUnreadableError(path, getErrorMessage(error));
	}
	const document = options.validate(parseVersioned(path, raw, options.version));
	if (document !== undefined) return document;
	throw new StateFileUnreadableError(path, options.invalid);
}

/** A state file that exists but could not be read: never the same as one with no state. */
export class StateFileUnreadableError extends Error implements TaggedError {
	readonly _tag: string = "StateFileUnreadable";
	readonly path: string;

	constructor(path: string, reason: string) {
		super(`${path} could not be read: ${reason}`);
		this.name = "StateFileUnreadableError";
		this.path = path;
	}
}

export class StateFileVersionError extends StateFileUnreadableError {
	override readonly _tag = "StateFileVersion";

	constructor(
		path: string,
		readonly foundVersion: number,
		readonly supportedVersion: number,
	) {
		super(
			path,
			`version ${foundVersion} is newer than supported version ${supportedVersion}; update buncargo before changing this state`,
		);
		this.name = "StateFileVersionError";
	}
}

export interface ListRegistryReadOptions {
	/** Throw {@link StateFileUnreadableError} for an unreadable file, which otherwise reads as `[]`. */
	strict?: boolean;
}

type ChangeEntries<T> = (
	entries: T[],
) => T[] | undefined | Promise<T[] | undefined>;

export interface ListRegistry<T> {
	/** Entries on disk, or `[]` when the file is missing (see `strict`). */
	read(path: string, options?: ListRegistryReadOptions): Promise<T[]>;
	/**
	 * {@link read} for a synchronous caller, always lenient: an unreadable
	 * file or a newer version reads as `[]`.
	 */
	readSync(path: string): T[];
	/** Persist entries, removing the file when none are left. */
	write(path: string, entries: T[]): Promise<void>;
	/**
	 * Read the entries, change them and write the result, reading the file
	 * once. `change` returns `undefined` to leave the file as it is. Reads
	 * like a lenient {@link read}; serializing writers is the caller's lock.
	 */
	update(path: string, change: ChangeEntries<T>): Promise<void>;
}

/**
 * A `{ version, <key>: T[] }` state file, deleted with its last entry. An older
 * version or malformed payload reads as empty and invalid entries are dropped,
 * their bytes kept in a recovery file by the next write. A newer version always throws.
 */
export function defineListRegistry<T>(options: {
	version: number;
	key: string;
	isEntry: (value: unknown) => value is T;
	afterWrite?: (path: string) => void;
}): ListRegistry<T> {
	const { version, key, isEntry, afterWrite } = options;

	function payload(value: unknown): unknown[] | undefined {
		if (!isRecord(value) || value.version !== version) return undefined;
		const entries = value[key];
		return Array.isArray(entries) ? entries : undefined;
	}

	const validate = (value: unknown) => payload(value)?.filter(isEntry);

	/** Decide whether the original bytes need preserving before the caller can mutate entries. */
	async function update(path: string, change: ChangeEntries<T>): Promise<void> {
		const raw = await readIfPresent(path);
		const original =
			raw === undefined
				? undefined
				: payload(parseVersioned(path, raw, version));
		const valid = original?.filter(isEntry) ?? [];
		const repair = original?.length !== valid.length;
		const entries = await change(valid);
		if (!entries) return;

		if (raw !== undefined && repair) {
			const backup = `${path}.recovery-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2)}`;
			await writeFile(backup, raw, {
				encoding: "utf-8",
				mode: 0o600,
				flag: "wx",
			});
			afterWrite?.(backup);
		}

		if (entries.length === 0) {
			await rm(path, { force: true });
			return;
		}

		const nextRaw = serialize({ version, [key]: entries });
		if (raw === nextRaw) return;

		await writeFileAtomic(path, nextRaw, { afterWrite, mode: 0o600 });
	}

	return {
		async read(path, readOptions = {}) {
			let raw: string | undefined;
			try {
				raw = await readIfPresent(path);
			} catch (error) {
				if (!readOptions.strict) return [];
				throw new StateFileUnreadableError(path, getErrorMessage(error));
			}
			if (raw === undefined) return [];

			const value = parseVersioned(path, raw, version);
			const entries = validate(value);
			if (entries) return entries;

			if (!readOptions.strict) return [];
			throw new StateFileUnreadableError(
				path,
				`not a valid version ${version} ${key} document`,
			);
		},
		readSync(path) {
			return readJsonDocumentSync(path, validate) ?? [];
		},
		write: (path, entries) => update(path, () => entries),
		update,
	};
}
