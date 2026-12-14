import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { nextStockModeEnabled } from "../core/runtime-flags";
import { discoverNextWarmPaths } from "./warm";

const digest = (value: string) =>
	createHash("sha256").update(value).digest("hex");
const IMMUTABLE_FILE = /^\d+\.(sst|blob|meta|del)$/;
const LOCKFILES = [
	"pnpm-lock.yaml",
	"bun.lock",
	"package-lock.json",
	"yarn.lock",
];
const SHARED_INPUTS = [
	...LOCKFILES,
	"pnpm-workspace.yaml",
	"package.json",
	".nvmrc",
	"tsconfig.base.json",
	"tsconfig.json",
	"next.config.base.js",
];
const APP_INPUTS = [
	"package.json",
	"tsconfig.json",
	"tsr.config.json",
	"next.config.ts",
	"next.config.js",
	"next.config.mjs",
];

function isDir(dir: string): boolean {
	return Boolean(fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory());
}

function readCurrentCommit(dir: string): string {
	const file = path.join(dir, "CURRENT");
	if (!fs.lstatSync(file).isFile()) throw new Error("Missing Turbopack commit");
	const content = fs.readFileSync(file, "utf8");
	const { commit_time, max_sequence_number } = JSON.parse(content);
	if (
		!Number.isFinite(Date.parse(commit_time)) ||
		!Number.isSafeInteger(max_sequence_number) ||
		max_sequence_number <= 0
	) {
		throw new Error("Invalid Turbopack commit");
	}
	return content;
}

// Match Next 16's turbopack-cache-seed rules. Only immutable database files
// can share inodes. Never copy generated pages, responses, locks or env files.
function copyDatabase(from: string, to: string): string {
	if (!isDir(from)) throw new Error("Invalid cache directory");
	const before = readCurrentCommit(from);
	const files = fs.readdirSync(from).sort();
	if (!files.some((file) => file.endsWith(".sst"))) {
		throw new Error("Empty cache");
	}
	fs.mkdirSync(to);
	const { max_sequence_number } = JSON.parse(before);
	const sizes = files.map((file) => {
		const src = path.join(from, file);
		const dst = path.join(to, file);
		const stat = fs.lstatSync(src);
		if (!stat.isFile()) throw new Error("Invalid cache file");
		if (IMMUTABLE_FILE.test(file)) {
			if (Number.parseInt(file, 10) > max_sequence_number) {
				throw new Error("Uncommitted cache data");
			}
			fs.linkSync(src, dst);
		} else if (file === "CURRENT" || file === "LOG") {
			fs.copyFileSync(src, dst);
		} else {
			throw new Error("Unknown cache format");
		}
		return [file, fs.statSync(dst).size];
	});
	if (readCurrentCommit(from) !== before || readCurrentCommit(to) !== before) {
		throw new Error("Cache changed");
	}
	return digest(JSON.stringify([before, sizes]));
}

// Build in a unique sibling; rename cannot overwrite a populated directory.
function stage(
	parent: string,
	target: string,
	fill: (dir: string) => void,
): void {
	const tmp = fs.mkdtempSync(path.join(parent, ".seed-"));
	try {
		fill(tmp);
		fs.renameSync(tmp, target);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["--no-optional-locks", ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		timeout: 2000,
	}).trim();
}

function identity(
	cwd: string,
	adapterPath: string | undefined,
	version: string,
): { repoHash: string; key: string } | undefined {
	const [repo, head] = git(
		cwd,
		"rev-parse",
		"--path-format=absolute",
		"--git-common-dir",
		"HEAD",
	).split("\n");
	if (
		!repo ||
		!head ||
		!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) ||
		git(cwd, "status", "--porcelain", "--untracked-files=normal")
	) {
		return undefined;
	}
	const appPrefix = git(cwd, "rev-parse", "--show-prefix").replace(/\/$/, "");
	const appPaths = APP_INPUTS.map((name) =>
		appPrefix ? `${appPrefix}/${name}` : name,
	);
	const inputs = git(
		cwd,
		"ls-tree",
		"--full-tree",
		"HEAD",
		"--",
		...SHARED_INPUTS,
		...appPaths,
	);
	if (!LOCKFILES.some((lock) => inputs.includes(`\t${lock}`))) {
		return undefined;
	}
	const adapterContent =
		adapterPath && fs.existsSync(adapterPath)
			? fs.readFileSync(adapterPath, "utf8")
			: "";
	const loaderContent =
		adapterPath &&
		fs.existsSync(
			path.join(path.dirname(adapterPath), "fa-reexport-loader.cjs"),
		)
			? fs.readFileSync(
					path.join(path.dirname(adapterPath), "fa-reexport-loader.cjs"),
					"utf8",
				)
			: "";
	const family = digest(
		JSON.stringify([
			repo,
			inputs,
			version,
			process.platform,
			process.arch,
			adapterContent,
			loaderContent,
		]),
	);
	return {
		repoHash: digest(repo).slice(0, 16),
		key: `${family}-${head}`,
	};
}

function snapshots(root: string): string[] {
	if (!isDir(root)) return [];
	return fs
		.readdirSync(root, { withFileTypes: true })
		.filter(
			(entry) =>
				entry.isDirectory() &&
				/^[a-f0-9]{64}-(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(entry.name),
		)
		.map(({ name }) => ({
			name,
			mtime: fs.lstatSync(path.join(root, name)).mtimeMs,
		}))
		.sort((a, b) => b.mtime - a.mtime)
		.map((entry) => entry.name);
}

// Prefer the exact commit, else a clean git ancestor in the same input family.
function selectSnapshot(
	cwd: string,
	root: string,
	key: string,
): string | undefined {
	if (isDir(path.join(root, key))) return key;
	const [family, head] = key.split("-");
	for (const candidate of snapshots(root)) {
		const [group, revision] = candidate.split("-");
		if (group !== family || !revision || !head) continue;
		try {
			git(cwd, "merge-base", "--is-ancestor", revision, head);
			return candidate;
		} catch {
			// Not an ancestor or unavailable in a shallow clone.
		}
	}
	return undefined;
}

function versionDir(parent: string, version: string): string {
	const versions = fs
		.readdirSync(parent)
		.filter(
			(entry) =>
				entry.startsWith(`v${version}-`) &&
				/^v16\.\d+\.\d+-[a-f0-9]+$/.test(entry),
		);
	if (versions.length !== 1) {
		throw new Error("Missing or ambiguous cache version");
	}
	return versions[0]!;
}

// Do not traverse symlinks when creating cache directories.
function ensureDirectory(base: string, ...segments: string[]): string {
	let dir = base;
	for (const segment of segments) {
		dir = path.join(dir, segment);
		if (isDir(dir)) continue;
		try {
			fs.mkdirSync(dir, { mode: 0o700 });
		} catch (error) {
			if (!isDir(dir)) throw error;
		}
	}
	return dir;
}

function resolveNextVersion(cwd: string): string | undefined {
	let dir = path.resolve(cwd);
	for (let depth = 0; depth < 6; depth++) {
		const candidate = path.join(dir, "node_modules/next/package.json");
		if (fs.existsSync(candidate)) {
			const pkg = JSON.parse(fs.readFileSync(candidate, "utf8")) as {
				version?: string;
			};
			return pkg.version;
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return undefined;
}

/** Options for {@link prepareTurbopackCache}. */
export interface PrepareTurbopackCacheOptions {
	/** Optional Next dev adapter path hashed into the cache family. */
	adapterPath?: string;
	/** Warm paths that must succeed before publishing a new snapshot. */
	warmPaths?: readonly string[];
	/** Optional callback invoked when a snapshot is seeded or saved. */
	onLog?: (message: string) => void;
}

/**
 * Seed `.next/dev/cache/turbopack` from a clean ancestor snapshot under
 * `~/.buncargo/cache/next/` before spawning Next 16, and return a callback
 * that publishes a new snapshot once all warm routes finish and Turbopack
 * commits its tables. Never throws: failures fall back to a normal cold start.
 */
export function prepareTurbopackCache(
	cwd: string,
	options: PrepareTurbopackCacheOptions = {},
): ((route: string, requestedAt?: number) => boolean) | undefined {
	try {
		if (nextStockModeEnabled()) return undefined;
		const local = path.join(cwd, ".next/dev/cache/turbopack");
		if (fs.lstatSync(local, { throwIfNoEntry: false })) return undefined;
		const version = resolveNextVersion(cwd);
		if (!version || !/^16\.\d+\.\d+$/.test(version)) return undefined;
		const id = identity(cwd, options.adapterPath, version);
		if (!id) return undefined;

		const app = path.basename(cwd);
		const root = ensureDirectory(
			os.homedir(),
			".buncargo",
			"cache",
			"next",
			id.repoHash,
			app,
		);
		const selected = selectSnapshot(cwd, root, id.key);
		if (selected) {
			const seed = path.join(root, selected);
			const db = versionDir(seed, version);
			const parent = ensureDirectory(cwd, ".next", "dev", "cache");
			stage(parent, local, (tmp) => {
				const d = copyDatabase(path.join(seed, db), path.join(tmp, db));
				if (d !== fs.readFileSync(path.join(seed, "digest"), "utf8")) {
					throw new Error("Incomplete snapshot");
				}
			});
			const rev = selected.split("-")[1]?.slice(0, 10) ?? "ancestor";
			options.onLog?.(`Seeded Turbopack cache from ${rev}`);
			if (selected === id.key) return undefined;
		}

		const warmPaths =
			options.warmPaths && options.warmPaths.length > 0
				? options.warmPaths
				: discoverNextWarmPaths(cwd).map((p) =>
						typeof p === "string" ? p : p.path,
					);
		return publishAfterWarm({
			cwd,
			adapterPath: options.adapterPath,
			version,
			root,
			local,
			key: id.key,
			warmPaths,
			onLog: options.onLog,
		});
	} catch {
		// Git, cache format, permissions, or cross-device errors never block dev.
		return undefined;
	}
}

function publishAfterWarm(options: {
	cwd: string;
	adapterPath: string | undefined;
	version: string;
	root: string;
	local: string;
	key: string;
	warmPaths: readonly string[];
	onLog?: (message: string) => void;
}): (route: string, requestedAt?: number) => boolean {
	const { cwd, adapterPath, version, root, local, key, warmPaths, onLog } =
		options;
	const snapshot = path.join(root, key);
	const pending = new Set(warmPaths);
	return (route: string, requestedAt = Date.now()) => {
		if (!pending.delete(route) || pending.size > 0) return false;
		let attempts = 0;
		const publish = () => {
			try {
				if (
					isDir(snapshot) ||
					!isDir(local) ||
					fs.realpathSync(local) !== local
				) {
					return;
				}
				const db = versionDir(local, version);
				const source = path.join(local, db);
				if (!isDir(source)) return;
				const stamp = fs.lstatSync(path.join(source, "CURRENT")).mtimeMs;
				if (
					stamp < requestedAt ||
					Date.now() - stamp < 5000 ||
					Date.now() - fs.lstatSync(source).mtimeMs < 5000
				) {
					if (++attempts < 20) setTimeout(publish, 2500).unref();
					return;
				}
				if (identity(cwd, adapterPath, version)?.key !== key) return;
				if (fs.realpathSync(root) !== root) return;
				stage(root, snapshot, (tmp) => {
					const d = copyDatabase(source, path.join(tmp, db));
					fs.writeFileSync(path.join(tmp, "digest"), d);
				});
				onLog?.("Saved Turbopack cache for matching worktrees");
				for (const old of snapshots(root).slice(2)) {
					fs.rmSync(path.join(root, old), { recursive: true, force: true });
				}
			} catch {
				// A cache flush, another publisher or unsupported FS can win.
			}
		};
		setTimeout(publish, 7000).unref();
		return true;
	};
}
