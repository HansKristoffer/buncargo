import { type Dirent, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "hanzio";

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
	const prefix: string[] = [];
	for (const segment of segments) {
		if (/[*?[{!]/.test(segment)) break;
		if (segment) prefix.push(segment);
	}
	return prefix.join("/");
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
	const clean = (pattern: string) =>
		pattern.replace(/^\.\//, "").replace(/\/+$/, "");
	const negated = patterns
		.filter((pattern) => pattern.startsWith("!"))
		.map((pattern) => new Bun.Glob(clean(pattern.slice(1))));
	const paths = new Set<string>();
	const record = (rel: string) => {
		if (negated.some((negation) => negation.match(rel))) return;
		paths.add(rel);
	};

	// Walk directly with `readdirSync` instead of `Bun.Glob.scanSync` so we
	// prune `node_modules` and dot directories before descending into them.
	for (const rawPattern of patterns) {
		if (rawPattern.startsWith("!")) continue;
		const pattern = clean(rawPattern);
		if (!pattern) continue;

		if (!/[*?[{!]/.test(pattern)) {
			const segments = pattern.split("/");
			if (segments.includes("node_modules")) continue;
			const kind = statKind(join(root, pattern));
			if (directories ? kind === "dir" : kind === "file") record(pattern);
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
				const nextDepth = depth + 1;
				const isDir = entry.isDirectory();
				const isFile = entry.isFile();
				const linkKind =
					!isDir && !isFile && entry.isSymbolicLink()
						? statKind(join(root, rel))
						: undefined;
				const entryIsDir = isDir || linkKind === "dir";
				const entryIsFile = isFile || linkKind === "file";

				if (directories) {
					if (entryIsDir && glob.match(rel)) record(rel);
				} else if (entryIsFile && glob.match(rel)) {
					record(rel);
				}

				// Match `Bun.Glob.scanSync`'s `followSymlinks: false` default so cyclic
				// directory symlinks never cause unbounded recursion.
				if (isDir) walk(rel, nextDepth);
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
