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
import type { Guard } from "./json-shape";

/**
 * Reading and writing buncargo's persisted state files (`routes.json`,
 * `hosts-service.json`, `offsets.json`), and the atomic file writer every
 * other replaced-in-place file shares.
 *
 * Every read goes through a validator, so a hand-edited or half-written file
 * degrades to "no state" instead of surfacing as a nonsense value later. Every
 * write creates the parent directory, and list registries delete the file once
 * their last entry is gone rather than leaving an empty shell behind.
 *
 * Writes land through a temp file and a rename, which is atomic within a
 * directory. These files have concurrent readers (the hosts daemon re-reads
 * `routes.json` every second), and a plain `writeFile` truncates first, so a
 * reader could otherwise catch the file empty and conclude there is no state.
 * Serializing writers is a separate concern; see `withFileLock`.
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
	try {
		const value: unknown = JSON.parse(raw);
		const result = check(value);
		if (typeof result !== "boolean") return result;
		return result ? (value as T) : undefined;
	} catch {
		return undefined;
	}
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
	mkdirSync(dirname(path), {
		recursive: true,
		...(options.dirMode !== undefined ? { mode: options.dirMode } : {}),
	});
	const temp = tempPathFor(path);
	try {
		writeFileSync(temp, data, {
			...(options.mode !== undefined ? { mode: options.mode } : {}),
			flag: "wx",
		});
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
	options: { afterWrite?: (path: string) => void; mode?: number } = {},
): void {
	writeFileAtomicSync(path, serialize(document), {
		afterWrite: options.afterWrite,
		mode: options.mode ?? 0o600,
	});
}

export async function writeJsonDocument(
	path: string,
	document: unknown,
	options: { afterWrite?: (path: string) => void; mode?: number } = {},
): Promise<void> {
	await writeFileAtomic(path, serialize(document), {
		afterWrite: options.afterWrite,
		mode: options.mode ?? 0o600,
	});
}

/** Whether a filesystem call failed because the file does not exist. */
export function isMissingFile(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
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

/**
 * A state file that exists but could not be turned into state.
 *
 * Worth its own type because the alternative, a missing file, means the
 * opposite to a reader. Collapsing the two is what let the hosts daemon serve
 * an empty world from a registry full of routes it simply could not read.
 */
export class StateFileUnreadableError extends Error {
	readonly path: string;

	constructor(path: string, reason: string) {
		super(`${path} could not be read: ${reason}`);
		this.name = "StateFileUnreadableError";
		this.path = path;
	}
}

export class StateFileVersionError extends StateFileUnreadableError {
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
	/**
	 * Throw {@link StateFileUnreadableError} instead of degrading an existing
	 * but unreadable file to `[]`.
	 *
	 * Writers may repair corrupt state; the original bytes are preserved before
	 * replacement. Newer versions always throw, even for lenient readers.
	 */
	strict?: boolean;
}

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
	update(
		path: string,
		change: (entries: T[]) => T[] | undefined | Promise<T[] | undefined>,
	): Promise<void>;
}

/**
 * A `{ version, <key>: T[] }` state file.
 *
 * Older versions and malformed payloads read as empty in lenient mode;
 * individual invalid entries are dropped. Newer versions always fail closed.
 * A repair preserves the original file before replacing or deleting it.
 */
export function defineListRegistry<T>(options: {
	version: number;
	key: string;
	isEntry: (value: unknown) => value is T;
	afterWrite?: (path: string) => void;
	mode?: number;
}): ListRegistry<T> {
	const { version, key, isEntry, afterWrite, mode = 0o600 } = options;

	const validate: JsonValidator<T[]> = (value) => {
		if (!isRecord(value) || value.version !== version) return undefined;
		const entries = value[key];
		if (!Array.isArray(entries)) return undefined;
		return entries.filter(isEntry);
	};

	const parseChecked = (path: string, raw: string) =>
		parseVersioned(path, raw, version);

	/** The file's text, or `undefined` when it does not exist. */
	async function readRaw(path: string): Promise<string | undefined> {
		try {
			return await readFile(path, "utf-8");
		} catch (error) {
			if (isMissingFile(error)) return undefined;
			throw error;
		}
	}

	/** Write `entries` over the file that read as `raw`. */
	async function store(
		path: string,
		raw: string | undefined,
		entries: T[],
		parsedRaw?: { parsed: true; value: unknown },
	): Promise<void> {
		if (raw !== undefined) {
			const value = parsedRaw?.parsed
				? parsedRaw.value
				: parseChecked(path, raw);
			const valid = validate(value);
			const payload = isRecord(value) ? value[key] : undefined;
			if (
				!valid ||
				!Array.isArray(payload) ||
				valid.length !== payload.length
			) {
				// Preserve precisely the bytes being repaired, before destructive
				// replacement (including an empty-list deletion). The caller's
				// mutation lock covers this check and publication together.
				const backup = `${path}.recovery-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2)}`;
				await writeFile(backup, raw, { encoding: "utf-8", mode, flag: "wx" });
				afterWrite?.(backup);
			}
		}

		if (entries.length === 0) {
			await rm(path, { force: true });
			return;
		}

		const nextRaw = serialize({ version, [key]: entries });
		if (raw === nextRaw) return;

		await writeFileAtomic(path, nextRaw, { afterWrite, mode });
	}

	return {
		async read(path, readOptions = {}) {
			let raw: string | undefined;
			try {
				raw = await readRaw(path);
			} catch (error) {
				if (!readOptions.strict) return [];
				throw new StateFileUnreadableError(path, getErrorMessage(error));
			}
			if (raw === undefined) return [];

			const value = parseChecked(path, raw);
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
		async write(path, entries) {
			await store(path, await readRaw(path), entries);
		},
		async update(path, change) {
			const raw = await readRaw(path);
			const value = raw !== undefined ? parseChecked(path, raw) : undefined;
			const entries = value === undefined ? [] : (validate(value) ?? []);
			const next = await change(entries);
			if (next) await store(path, raw, next, { parsed: true, value });
		},
	};
}
