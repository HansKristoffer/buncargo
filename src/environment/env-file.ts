/**
 * Keep a repo's dotenv pointing at the ports buncargo actually bound.
 *
 * buncargo injects the right values into the processes it spawns, but `bun test`,
 * an ad-hoc `bun run`, Playwright and GUI clients read `.env` from disk. The port
 * offset is a hash of the project name and shifts again per worktree, so a
 * hand-written `localhost:5432` is stale by construction.
 *
 * The file stays the repo's contract: this only ever rewrites the value of a key
 * that is already there, and only when that value looks like something buncargo
 * owns. A deliberate override, such as a cloned remote database or a shared
 * staging service, survives untouched.
 */

import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { buildSharedEnvValues } from "../core/env";
import type { PortMap, UrlMap } from "../core/ports";
import { writeFileAtomic } from "../core/registry-file";
import type { EnvFileOption, EnvFileOptions, ResolvedService } from "../types";

/** `.env` line: optional `export`, a key, `=`, then the value. */
const ENV_LINE =
	/^([ \t]*(?:export[ \t]+)?)([A-Za-z_][A-Za-z0-9_]*)([ \t]*=[ \t]*)(.*?)(\r?\n?)$/;

/**
 * Whether buncargo may overwrite this value.
 *
 * True for unset, a bare port number, or an address already on loopback.
 * Everything else is someone's deliberate choice.
 */
export function isReplaceableEnvValue(value: string): boolean {
	const trimmed = value.trim().replace(/^["']|["']$/g, "");
	if (trimmed === "") return true;
	if (/^\d+$/.test(trimmed)) return true;

	const host = trimmed.match(/^[a-z+]+:\/\/(?:[^@/]*@)?([^:/?]+)/i)?.[1];
	return host === "localhost" || host === "127.0.0.1";
}

export interface EnvFileRewrite {
	contents: string;
	/** Keys whose value this changed. */
	changed: string[];
}

/**
 * Replace the value of each key in `updates`, preserving comments, ordering and
 * every other byte.
 */
export function rewriteEnvValues(
	contents: string,
	updates: Readonly<Record<string, string | undefined>>,
): EnvFileRewrite {
	const changed: string[] = [];

	// Split after each newline so the terminator stays attached to its line and
	// a file with no trailing newline round-trips unchanged.
	const next = contents
		.split(/(?<=\n)/)
		.map((line) => {
			const match = line.match(ENV_LINE);
			if (!match) return line;

			const [, prefix, key, separator, value, newline] = match;
			if (key === undefined) return line;

			const replacement = updates[key];
			if (
				replacement === undefined ||
				replacement === value ||
				!isReplaceableEnvValue(value ?? "")
			) {
				return line;
			}

			changed.push(key);
			return `${prefix}${key}${separator}${replacement}${newline}`;
		})
		.join("");

	return { contents: next, changed };
}

/**
 * The values a dotenv may adopt, keyed exactly as the injected environment.
 *
 * Built from the *loopback* URLs, never the named `https://` hosts: the whole
 * reason to write this file is tooling that cannot use the local CA.
 */
function buildBaseEnvFileUpdates(input: {
	projectName: string;
	services: Record<string, ResolvedService>;
	ports: PortMap;
	loopbackUrls: UrlMap;
}): Record<string, string> {
	const shared = buildSharedEnvValues({
		projectName: input.projectName,
		services: input.services,
		ports: input.ports,
		// Deliberately the loopback map in the `urls` slot, so `<NAME>_URL` and
		// the service aliases (`DATABASE_URL`, ...) land on localhost.
		urls: input.loopbackUrls,
		loopbackUrls: input.loopbackUrls,
		publicUrls: {},
	});

	const updates: Record<string, string> = {};
	for (const [key, value] of Object.entries(shared)) {
		if (value !== undefined) updates[key] = String(value);
	}
	return updates;
}

export function buildEnvFileUpdates(input: {
	projectName: string;
	services: Record<string, ResolvedService>;
	ports: PortMap;
	loopbackUrls: UrlMap;
	values?: EnvFileOptions["values"];
}): Record<string, string> {
	const updates = buildBaseEnvFileUpdates(input);

	// Last, so a repo can correct a computed value rather than only add to it.
	for (const [key, value] of Object.entries(
		input.values?.(input.ports, input.loopbackUrls) ?? {},
	)) {
		if (value !== undefined) updates[key] = String(value);
	}

	return updates;
}

type NormalizedEnvFileOptions = Required<Pick<EnvFileOptions, "path">> &
	EnvFileOptions;

function normalizeEnvFileEntry(
	entry: string | EnvFileOptions,
): NormalizedEnvFileOptions {
	if (typeof entry === "string") return { path: entry };
	return { ...entry, path: entry.path ?? ".env" };
}

/** Normalize {@link EnvFileOption} into the ordered list of dotenv targets to sync. */
function resolveEnvFileList(
	envFile: EnvFileOption | undefined,
): NormalizedEnvFileOptions[] {
	if (!envFile) return [];
	if (envFile === true) return [{ path: ".env" }];
	if (Array.isArray(envFile)) return envFile.map(normalizeEnvFileEntry);
	return [normalizeEnvFileEntry(envFile as string | EnvFileOptions)];
}

function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export interface EnvFileSyncResult {
	/** Absolute path of the file considered. */
	path: string;
	/** Keys whose value changed. */
	changed: string[];
	/** Whether the file was bootstrapped from `createFrom`. */
	created: boolean;
	/** Set when nothing was written because there is no file to update. */
	absent?: boolean;
}

async function syncOneEnvFile(
	options: NormalizedEnvFileOptions,
	input: {
		root: string;
		ports: PortMap;
		loopbackUrls: UrlMap;
		baseUpdates: Record<string, string>;
	},
): Promise<EnvFileSyncResult> {
	const path = isAbsolute(options.path)
		? options.path
		: resolve(input.root, options.path);

	let contents: string;
	let created = false;
	try {
		contents = await readFile(path, "utf-8");
	} catch (error) {
		if (!isMissing(error)) throw error;
		if (!options.createFrom) {
			// Never conjure a dotenv the repo did not ask for.
			return { path, changed: [], created: false, absent: true };
		}

		const template = isAbsolute(options.createFrom)
			? options.createFrom
			: resolve(input.root, options.createFrom);

		try {
			contents = await readFile(template, "utf-8");
			created = true;
		} catch (error) {
			if (!isMissing(error)) throw error;
			return { path, changed: [], created: false, absent: true };
		}
	}

	let updates = input.baseUpdates;
	if (options.values) {
		updates = { ...input.baseUpdates };
		for (const [key, value] of Object.entries(
			options.values(input.ports, input.loopbackUrls) ?? {},
		)) {
			if (value !== undefined) updates[key] = String(value);
		}
	}

	const { contents: next, changed } = rewriteEnvValues(contents, updates);

	if (changed.length === 0 && !created) {
		return { path, changed, created };
	}

	await writeFileAtomic(path, next);
	return { path, changed, created };
}

/**
 * Sync every configured dotenv in place.
 *
 * Writes through a temp file and a rename so a concurrent reader, such as a
 * test runner loading `.env` while this runs, never sees a truncated file. The
 * file keeps its mode. Only a missing file is absent; any other read error
 * throws, rather than passing for a dotenv the repo does not have.
 */
export async function syncEnvFiles(input: {
	root: string;
	envFile: EnvFileOption | undefined;
	projectName: string;
	services: Record<string, ResolvedService>;
	ports: PortMap;
	loopbackUrls: UrlMap;
}): Promise<EnvFileSyncResult[]> {
	const entries = resolveEnvFileList(input.envFile);
	if (entries.length === 0) return [];
	const baseUpdates = buildBaseEnvFileUpdates(input);
	return Promise.all(
		entries.map((entry) =>
			syncOneEnvFile(entry, {
				root: input.root,
				ports: input.ports,
				loopbackUrls: input.loopbackUrls,
				baseUpdates,
			}),
		),
	);
}
