import { type Dirent, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { isRecord, trimTrailingSlash } from "hanzio";
import { readPackageJson } from "../core/package-manager";
import { findMonorepoRoot } from "../core/ports";
import { shellQuote } from "../core/shell-quote";
import type { AppConfig } from "../types";

/**
 * Marks an app `discoverApps` produced, for `buncargo build --discovered`.
 * Registered for the same reason as the integrations' mark: the CLI reading
 * it may be another install than the config's `buncargo`.
 */
const DISCOVERED_APP = Symbol.for("buncargo.discovered");

export interface DiscoverAppsOptions {
	/** Workspace directories, relative to the repo root, e.g. `extensions/*`. */
	globs: readonly string[];
	/** The package script that runs the app. Only workspaces that define it are included. Default: `dev` */
	script?: string;
	/** Package script runner. Default: `bun`. */
	runner?: "bun" | "npm" | "pnpm" | "yarn";
	/** Default: `worker`. A `server` needs `port`. */
	kind?: "worker" | "server";
	/** Base port for servers; each discovered app takes the next one, in name order. */
	port?: number;
	/**
	 * A package script run once, to completion, before the app's `script`
	 * starts, e.g. `build` so assets exist before a watcher and other tools
	 * read them. Skipped for a workspace that does not define it.
	 */
	prebuild?: string;
	/** Extra fields for every discovered app, e.g. `{ healthEndpoint: '/health' }`. */
	app?: Partial<Omit<AppConfig, "kind" | "port" | "devCommand" | "cwd">>;
	/** Default: the monorepo root of the working directory. */
	root?: string;
}

interface WorkspaceManifest {
	/** Relative to the root, e.g. `apps/web`. */
	dir: string;
	scripts: Readonly<Record<string, unknown>>;
}

const SKIP_WALK_DIRS = new Set([
	"node_modules",
	".git",
	".buncargo",
	".next",
	".nuxt",
	".svelte-kit",
	".turbo",
	".venv",
	"dist",
	"build",
	"out",
	"target",
	"coverage",
	"Pods",
]);

/** Leading directory segments of `pattern` before any glob metacharacter. */
function staticGlobPrefix(pattern: string): string {
	const cleaned = pattern.replace(/^\.\//, "");
	const segments = cleaned.split("/");
	const prefix: string[] = [];
	for (const segment of segments) {
		if (/[*?[{!]/.test(segment)) break;
		if (segment) prefix.push(segment);
	}
	return prefix.join("/");
}

function walkPackageJsonPaths(
	root: string,
	startPrefix: string,
	matchers: readonly Bun.Glob[],
): string[] {
	const matched: string[] = [];
	const walk = (prefix: string) => {
		const dir = prefix ? join(root, prefix) : root;
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (SKIP_WALK_DIRS.has(entry.name)) continue;
				walk(rel);
			} else if (
				entry.isFile() &&
				entry.name === "package.json" &&
				matchers.some((matcher) => matcher.match(rel))
			) {
				matched.push(rel);
			}
		}
	};
	walk(startPrefix);
	return matched;
}

/** Every readable `package.json` under the globs, outside `node_modules`, by directory. */
function findWorkspaces(
	root: string,
	globs: readonly string[],
): WorkspaceManifest[] {
	const found = new Map<string, WorkspaceManifest>();
	const recordPath = (path: string) => {
		if (path.includes("node_modules")) return;
		const dir = path.slice(0, -"/package.json".length);
		if (found.has(dir)) return;
		// Not a readable manifest: nothing to run.
		const pkg = readPackageJson(join(root, dir));
		if (!pkg) return;
		const scripts = isRecord(pkg.scripts) ? pkg.scripts : {};
		found.set(dir, { dir, scripts });
	};

	// Coalesce `**` globs by their static prefix so each subtree is walked at
	// most once instead of walking from the repo root for every glob.
	const recursiveByPrefix = new Map<string, Bun.Glob[]>();
	for (const glob of globs) {
		const pattern = `${trimTrailingSlash(glob).replace(/^\.\//, "")}/package.json`;
		if (!pattern.includes("**")) {
			for (const path of new Bun.Glob(pattern).scanSync({
				cwd: root,
				onlyFiles: true,
			})) {
				recordPath(path);
			}
			continue;
		}
		const prefix = staticGlobPrefix(pattern);
		const list = recursiveByPrefix.get(prefix);
		const matcher = new Bun.Glob(pattern);
		if (list) list.push(matcher);
		else recursiveByPrefix.set(prefix, [matcher]);
	}

	// Collapse descendant prefixes under any already-scheduled ancestor prefix
	// (e.g. `extensions/**` covers `extensions/nested/**`) so each subtree is
	// walked at most once.
	const prefixes = [...recursiveByPrefix.keys()].sort(
		(a, b) => a.length - b.length,
	);
	const merged = new Map<string, Bun.Glob[]>();
	for (const prefix of prefixes) {
		const matchers = recursiveByPrefix.get(prefix) ?? [];
		const ancestor = [...merged.keys()].find(
			(existing) => existing === "" || prefix.startsWith(`${existing}/`),
		);
		if (ancestor !== undefined) {
			merged.get(ancestor)?.push(...matchers);
		} else {
			merged.set(prefix, [...matchers]);
		}
	}
	for (const [prefix, matchers] of merged) {
		for (const path of walkPackageJsonPaths(root, prefix, matchers)) {
			recordPath(path);
		}
	}

	return [...found.values()].sort((a, b) => a.dir.localeCompare(b.dir));
}

/** A directory name as an app key: `@x/foo.bar` → `foo-bar`. */
function appName(dir: string): string {
	const name = basename(dir).replace(/[^A-Za-z0-9_-]/g, "-");
	return /^[A-Za-z]/.test(name) ? name : `app-${name}`;
}

/**
 * Apps for every workspace matching `globs` that defines `script`.
 *
 * ```ts
 * apps: {
 *   ...discoverApps({ globs: ["apps/extension-*", "extensions/*"], prebuild: "build" }),
 * }
 * ```
 *
 * Read when the config is evaluated, so a new workspace needs no config edit.
 * App keys are directory names; two workspaces with the same name are an
 * error rather than one silently replacing the other.
 */
export function discoverApps(
	options: DiscoverAppsOptions,
): Record<string, AppConfig> {
	const root = options.root ?? findMonorepoRoot();
	const script = options.script ?? "dev";
	const runScript = (name: string) =>
		`${options.runner ?? "bun"} run ${shellQuote(name)}`;
	const kind = options.kind ?? "worker";
	if (kind === "server" && options.port === undefined) {
		throw new Error("discoverApps: servers need a base `port`");
	}

	const apps: Record<string, AppConfig> = {};
	const dirs = new Map<string, string>();
	let nextPort = options.port ?? 0;

	for (const workspace of findWorkspaces(root, options.globs)) {
		const { scripts } = workspace;
		if (!scripts[script]) continue;
		const name = appName(workspace.dir);
		const clash = dirs.get(name);
		if (clash) {
			throw new Error(
				`discoverApps: ${clash} and ${workspace.dir} both become app "${name}"; rename one directory`,
			);
		}
		dirs.set(name, workspace.dir);

		const shared = {
			...options.app,
			devCommand: runScript(script),
			cwd: workspace.dir,
			...(options.prebuild && scripts[options.prebuild]
				? { prebuild: runScript(options.prebuild) }
				: {}),
			...(scripts.build ? { buildCommand: runScript("build") } : {}),
		};
		// `options.app` is typed against both kinds; validation catches a field
		// the chosen kind cannot take (a worker with a health endpoint).
		const app = (
			kind === "server"
				? { ...shared, port: nextPort++ }
				: { ...shared, kind: "worker" }
		) as AppConfig;
		Object.defineProperty(app, DISCOVERED_APP, {
			value: true,
			enumerable: true,
		});
		apps[name] = app;
	}
	return apps;
}

export function isDiscoveredApp(app: object | undefined): boolean {
	return Boolean(app && (app as { [DISCOVERED_APP]?: true })[DISCOVERED_APP]);
}
