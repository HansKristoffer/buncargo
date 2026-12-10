import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { findGitDir } from "./git-branch";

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
export const CONFIG_FILENAMES = ["dev.config.ts", "dev.config.js"] as const;

/**
 * Parse a Git remote URL (HTTPS, SSH URL, git://, or SCP-like `git@host:org/repo.git`)
 * into a lowercase `{ host, path }` pair, or `undefined` if unrecognized or unsafe.
 */
export function parseGitRemoteRepo(
	remoteUrl: string,
): GitRemoteRepo | undefined {
	const trimmed = remoteUrl.trim();
	if (!trimmed || trimmed.includes("\0")) return undefined;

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

	if (!host || !path) return undefined;
	if (
		host === "." ||
		host === ".." ||
		host.includes("/") ||
		host.includes("\\")
	) {
		return undefined;
	}

	const segments = path.split("/");
	if (
		segments.length < 2 ||
		segments.some(
			(segment) =>
				segment === "" ||
				segment === "." ||
				segment === ".." ||
				segment.includes("\\"),
		)
	) {
		return undefined;
	}

	return { host, path };
}

/**
 * Resolve the common git config path for a repository or worktree.
 * Worktrees store remotes in the main repository's `config` via `commondir`.
 */
function gitConfigPath(root: string): string | undefined {
	const gitDir = findGitDir(root);
	if (!gitDir) return undefined;

	const commonDirFile = join(gitDir, "commondir");
	if (existsSync(commonDirFile)) {
		try {
			const rel = readFileSync(commonDirFile, "utf-8").trim();
			if (rel) {
				const commonConfig = join(resolve(gitDir, rel), "config");
				if (existsSync(commonConfig)) return commonConfig;
			}
		} catch {
			// Fall back to gitDir/config below.
		}
	}

	const directConfig = join(gitDir, "config");
	return existsSync(directConfig) ? directConfig : undefined;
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
	const configPath = gitConfigPath(root);
	if (!configPath) return undefined;
	try {
		return parseRemoteUrlFromGitConfig(readFileSync(configPath, "utf-8"));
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
	const pathSegments = remote.path.split("/");
	const lastSegment = pathSegments[pathSegments.length - 1] ?? "";
	const parentSegments = pathSegments.slice(0, -1);

	const hostDir = [remote.host, ...pathSegments];
	const hostParent = [remote.host, ...parentSegments];

	return [
		...CONFIG_FILENAMES.map((file) => [...hostDir, file]),
		...CONFIG_EXTENSIONS.map((ext) => [...hostParent, `${lastSegment}${ext}`]),
		...CONFIG_FILENAMES.map((file) => [...pathSegments, file]),
		...CONFIG_EXTENSIONS.map((ext) => [
			...parentSegments,
			`${lastSegment}${ext}`,
		]),
	];
}

function isExistingFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/**
 * Resolve `segments` beneath `baseDir`, trying an exact lowercase lookup first
 * and falling back to case-insensitive directory matching for case-sensitive
 * filesystems (Linux).
 */
function resolveCaseInsensitive(
	baseDir: string,
	segments: readonly string[],
): string | undefined {
	const exact = join(baseDir, ...segments);
	if (isExistingFile(exact)) return exact;

	let current = baseDir;
	for (const segment of segments) {
		const direct = join(current, segment);
		if (existsSync(direct)) {
			current = direct;
			continue;
		}
		let entries: string[];
		try {
			entries = readdirSync(current);
		} catch {
			return undefined;
		}
		const target = segment.toLowerCase();
		const match = entries.find((entry) => entry.toLowerCase() === target);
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
