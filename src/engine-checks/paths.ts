import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const SOURCE_FILE_EXT = /\.(?:ts|tsx|mts|cts)$/;
const DECLARATION_FILE_EXT = /\.d\.(?:ts|mts|cts)$/;
const NODE_MODULES_SEGMENT = /(?:^|[\\/])node_modules(?:[\\/]|$)/;
const SKIPPED_DIRS = new Set(["node_modules", ".git"]);

/** Convert platform path separators to POSIX `/`. */
export function toPosixPath(filePath: string): string {
	return filePath.split(sep).join("/").replace(/\\/g, "/");
}

/** Normalize a repo-relative path to POSIX `/` without leading `./` or trailing `/`. */
export function normalizeRepoPath(filePath: string): string {
	return toPosixPath(filePath)
		.replace(/^(?:\.\/)+/, "")
		.replace(/\/+$/, "");
}

/** Resolve `root` to its canonical real path when it exists on disk. */
export function resolveRoot(root: string): string {
	const resolved = resolve(root);
	return existsSync(resolved) ? realpathSync(resolved) : resolved;
}

/** Whether `target` sits outside `rootDir`. */
export function isOutsideRoot(rootDir: string, target: string): boolean {
	const rel = toPosixPath(relative(rootDir, target));
	return rel === ".." || rel.startsWith("../") || isAbsolute(rel);
}

/** Whether `filePath` passes through a `node_modules` directory. */
export function isInNodeModules(filePath: string): boolean {
	return NODE_MODULES_SEGMENT.test(filePath);
}

/** Whether repo-relative `relFile` sits inside (or equals) any normalized repo prefix. */
export function matchesAnyPrefix(
	relFile: string,
	prefixes: readonly string[],
): boolean {
	for (const raw of prefixes) {
		const prefix = normalizeRepoPath(raw);
		if (prefix === "" || prefix === ".") return true;
		if (relFile === prefix || relFile.startsWith(`${prefix}/`)) return true;
	}
	return false;
}

/** Nearest `tsconfig.json` walking upward from `file` without leaving `rootDir`. */
export function nearestTsconfig(
	rootDir: string,
	file: string,
): string | undefined {
	let dir = dirname(file);
	while (!isOutsideRoot(rootDir, dir)) {
		const candidate = join(dir, "tsconfig.json");
		if (existsSync(candidate)) return candidate;
		if (dir === rootDir) break;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return undefined;
}

function isScannableSource(name: string): boolean {
	return SOURCE_FILE_EXT.test(name) && !DECLARATION_FILE_EXT.test(name);
}

/** Collect every non-declaration TypeScript source file under `paths`, sorted deterministically. */
export function collectSourceFiles(
	rootDir: string,
	paths: readonly string[],
): string[] {
	const found = new Set<string>();

	const walk = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const fullPath = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!SKIPPED_DIRS.has(entry.name)) walk(fullPath);
			} else if (isScannableSource(entry.name)) {
				found.add(fullPath);
			}
		}
	};

	for (const entryPath of paths) {
		const fullPath = resolve(rootDir, entryPath);
		if (!existsSync(fullPath)) continue;
		const stats = statSync(fullPath);
		if (stats.isDirectory()) {
			walk(fullPath);
		} else if (stats.isFile() && isScannableSource(fullPath)) {
			found.add(fullPath);
		}
	}

	return [...found].sort();
}
