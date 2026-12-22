import { type Dirent, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "hanzio";

const GLOB_CHARS = /[*?[{!]/;

/** `pattern` as the paths it matches are spelled; the root is `.`. */
export function cleanPattern(pattern: string): string {
	return pattern.replace(/^\.\//, "").replace(/\/+$/, "") || ".";
}

/** Whether any of `patterns` matches a path, compiled once for many paths. */
export function globMatcher(
	patterns: readonly string[],
): (path: string) => boolean {
	const globs = patterns.map((pattern) => new Bun.Glob(pattern));
	return (path) => globs.some((glob) => glob.match(path));
}

function statKind(path: string): "dir" | "file" | undefined {
	try {
		const stat = statSync(path);
		if (stat.isDirectory()) return "dir";
		if (stat.isFile()) return "file";
		return undefined;
	} catch {
		return undefined;
	}
}

/** Leading directory segments of `pattern` before any glob metacharacter. */
function staticPrefix(pattern: string): string {
	const segments = pattern.split("/");
	const firstGlob = segments.findIndex((segment) => GLOB_CHARS.test(segment));
	return segments.slice(0, firstGlob).filter(Boolean).join("/");
}

/** Max segment depth a pattern can match, or `undefined` when unbounded. */
function patternMaxDepth(pattern: string): number | undefined {
	if (pattern.includes("**") || pattern.includes("{")) return undefined;
	return pattern.split("/").filter(Boolean).length;
}

/**
 * The paths under `root` that any of `patterns` matches, relative to it,
 * sorted, each once. A `!pattern` (as `workspaces` allows) leaves out what it
 * matches. Nothing inside `node_modules` and no dot entry matches.
 */
export function globPaths(
	patterns: readonly string[],
	root: string,
	{ directories = false }: { directories?: boolean } = {},
): string[] {
	const wanted = directories ? "dir" : "file";
	const isNegated = globMatcher(
		patterns
			.filter((pattern) => pattern.startsWith("!"))
			.map((pattern) => cleanPattern(pattern.slice(1))),
	);
	const paths = new Set<string>();
	const record = (rel: string) => {
		if (!isNegated(rel)) paths.add(rel);
	};

	// Walk directly with `readdirSync` instead of `Bun.Glob.scanSync` so we
	// prune `node_modules` and dot directories before descending into them.
	for (const rawPattern of patterns) {
		if (rawPattern.startsWith("!")) continue;
		const pattern = cleanPattern(rawPattern);

		if (!GLOB_CHARS.test(pattern)) {
			if (pattern.split("/").includes("node_modules")) continue;
			if (statKind(join(root, pattern)) === wanted) record(pattern);
			continue;
		}

		const glob = new Bun.Glob(pattern);
		const startPrefix = staticPrefix(pattern);
		const startDepth = startPrefix ? startPrefix.split("/").length : 0;
		const maxDepth = patternMaxDepth(pattern);

		const walk = (prefix: string, depth: number) => {
			if (maxDepth !== undefined && depth >= maxDepth) return;
			const dir = prefix ? join(root, prefix) : root;
			let entries: Dirent[];
			try {
				entries = readdirSync(dir, { withFileTypes: true });
			} catch (error) {
				const code = isRecord(error) ? error.code : undefined;
				if (code === "ENOENT" || code === "ENOTDIR") return;
				throw error;
			}
			for (const entry of entries) {
				if (entry.name === "node_modules" || entry.name.startsWith(".")) {
					continue;
				}
				const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
				// `stat`, so a symlink counts as what it points at.
				if (glob.match(rel) && statKind(join(root, rel)) === wanted) {
					record(rel);
				}

				// Match `Bun.Glob.scanSync`'s `followSymlinks: false` default so cyclic
				// directory symlinks never cause unbounded recursion.
				if (entry.isDirectory()) walk(rel, depth + 1);
			}
		};

		walk(startPrefix, startDepth);
	}
	return [...paths].sort();
}

/**
 * The `.ts` and `.tsx` files under `dir`. A walk rather than a glob, so it
 * never descends into `node_modules` or a dot directory.
 */
export function countTypeScriptFiles(dir: string): number {
	let count = 0;
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return 0;
	}

	for (const entry of entries) {
		if (entry.name.startsWith(".")) continue;

		if (entry.isDirectory()) {
			if (entry.name !== "node_modules") {
				count += countTypeScriptFiles(join(dir, entry.name));
			}
		} else if (entry.isFile() && /\.tsx?$/.test(entry.name)) {
			count += 1;
		}
	}

	return count;
}
