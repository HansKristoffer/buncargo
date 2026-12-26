import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { findGitDirs } from "./git-branch";

/**
 * Git remote identity and `~/.buncargo/configs/` matching, read straight from
 * `.git/config` without forking git.
 *
 * Kept as a filesystem-only leaf beside `git-branch.ts` so `state-paths.ts`
 * and `loader/find-config-file.ts` can resolve user-level external configs
 * without pulling in process supervision or container runtimes.
 */

export interface GitRemoteRepo {
	/** Lowercase remote host, e.g. `"github.com"`. */
	readonly host: string;
	/** Lowercase normalized repository path, e.g. `"kanpla/kanpla"`. */
	readonly path: string;
}

const CONFIG_EXTENSIONS = [".ts", ".js"] as const;
/** Standard dev config filenames, in precedence order. */
export const CONFIG_FILENAMES: readonly string[] = [
	"dev.config.ts",
	"dev.config.js",
];

/** The config file's name directly in `root`, without walking up. */
export function findRootConfigFile(root: string): string | null {
	return CONFIG_FILENAMES.find((file) => existsSync(join(root, file))) ?? null;
}

/**
 * Parse a Git remote URL (HTTPS, SSH URL, git://, or SCP-like `git@host:org/repo.git`)
 * into a lowercase `{ host, path }` pair, or `undefined` if unrecognized.
 */
export function parseGitRemoteRepo(
	remoteUrl: string,
): GitRemoteRepo | undefined {
	const trimmed = remoteUrl.trim();
	if (!trimmed) return undefined;

	let rawHost = "";
	let rawPath = "";

	if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
		try {
			const parsed = new URL(trimmed);
			rawHost = parsed.hostname;
			rawPath = parsed.pathname;
		} catch {
			return undefined;
		}
	} else {
		const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(trimmed);
		if (!scp?.[1] || !scp[2]) return undefined;
		rawHost = scp[1];
		rawPath = scp[2];
	}

	const host = rawHost.trim().toLowerCase();
	const path = rawPath
		.trim()
		.replace(/^\/+|\/+$/g, "")
		.replace(/\.git$/i, "")
		.replace(/\/+$/g, "")
		.toLowerCase();

	// Matched only against real directory entries, so `..` or an empty segment
	// finds nothing and needs no check here.
	if (!host || !path.includes("/")) return undefined;
	return { host, path };
}

/**
 * Extract the remote URL from a `.git/config` text. Prefers `[remote "origin"]`
 * and falls back to the first `[remote "<name>"]` with a `url`.
 */
export function parseRemoteUrlFromGitConfig(text: string): string | undefined {
	let currentRemote: string | undefined;
	let fallbackUrl: string | undefined;

	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#") || line.startsWith(";")) continue;

		if (line.startsWith("[")) {
			const section = /^\[remote\s+"([^"]+)"\]$/i.exec(line);
			currentRemote = section?.[1];
			continue;
		}

		if (currentRemote === undefined) continue;
		const match = /^url\s*=\s*(.+?)\s*$/i.exec(line);
		if (!match?.[1]) continue;

		const rawValue = match[1].trim();
		const quoted = /^"([^"]*)"/.exec(rawValue);
		const url = (
			quoted ? quoted[1] : rawValue.replace(/\s+[#;].*$/, "")
		).trim();
		if (!url) continue;
		if (currentRemote === "origin") return url;
		fallbackUrl ??= url;
	}

	return fallbackUrl;
}

/** The checkout's primary Git remote URL, or `undefined` outside a repo or without remotes. */
function readGitRemoteUrl(root: string): string | undefined {
	const gitDirs = findGitDirs(root);
	if (!gitDirs) return undefined;
	try {
		return parseRemoteUrlFromGitConfig(
			readFileSync(join(gitDirs.commonDir, "config"), "utf-8"),
		);
	} catch {
		return undefined;
	}
}

/** Parsed `{ host, path }` of the checkout's primary Git remote. */
export function readGitRemoteRepo(root: string): GitRemoteRepo | undefined {
	const url = readGitRemoteUrl(root);
	return url ? parseGitRemoteRepo(url) : undefined;
}

/**
 * Relative path segments checked under `~/.buncargo/configs/` for a remote,
 * in precedence order:
 * 1. `<host>/<owner>/<repo>/dev.config.{ts,js}`
 * 2. `<host>/<owner>/<repo>.{ts,js}`
 * 3. `<owner>/<repo>/dev.config.{ts,js}`
 * 4. `<owner>/<repo>.{ts,js}`
 */
function userConfigCandidateSegments(
	remote: GitRemoteRepo,
): readonly (readonly string[])[] {
	return [`${remote.host}/${remote.path}`, remote.path].flatMap((base) => [
		...CONFIG_FILENAMES.map((file) => `${base}/${file}`.split("/")),
		...CONFIG_EXTENSIONS.map((ext) => `${base}${ext}`.split("/")),
	]);
}

function isExistingFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/**
 * Resolve `segments` beneath `baseDir` by matching actual directory entries
 * (exact match first, then case-insensitive). Walking entries instead of
 * short-circuiting on `statSync` returns the real on-disk casing on both
 * case-sensitive (Linux) and case-insensitive (macOS APFS) filesystems.
 */
function resolveCaseInsensitive(
	baseDir: string,
	segments: readonly string[],
): string | undefined {
	let current = baseDir;
	for (const segment of segments) {
		let entries: string[];
		try {
			entries = readdirSync(current);
		} catch {
			return undefined;
		}
		const target = segment.toLowerCase();
		const match =
			entries.find((entry) => entry === segment) ??
			entries.find((entry) => entry.toLowerCase() === target);
		if (!match) return undefined;
		current = join(current, match);
	}

	return isExistingFile(current) ? current : undefined;
}

/**
 * Locate a user-level external config under `configsDir` (`~/.buncargo/configs/`)
 * matching the Git remote of `root`, or `undefined` when none matches.
 */
export function findMatchingUserConfig(
	root: string,
	configsDir: string,
): string | undefined {
	if (!existsSync(configsDir)) return undefined;
	const remote = readGitRemoteRepo(root);
	if (!remote) return undefined;

	for (const segments of userConfigCandidateSegments(remote)) {
		const found = resolveCaseInsensitive(configsDir, segments);
		if (found) return found;
	}
	return undefined;
}
