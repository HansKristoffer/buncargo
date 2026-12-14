import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { anySignal } from "hanzio";
import type { AppWarmPath } from "../types/app";

const PAGE_EXTENSIONS = ["tsx", "ts", "jsx", "js"];
const OPTIONAL_CATCH_ALL = /^\[\[\.\.\.[^\]]+\]\]\.(tsx|ts|jsx|js)$/;
const APP_PAGE = /^page\.(tsx|ts|jsx|js)$/;
const HINT_LIMIT = 6;

function pageFile(pages: string, route: string): string | undefined {
	for (const ext of PAGE_EXTENSIONS) {
		for (const name of [route, path.join(route, "index")]) {
			const file = path.join(pages, `${name}.${ext}`);
			if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
		}
	}
	return undefined;
}

function pageRoot(appDir: string): string {
	const pages = path.join(appDir, "pages");
	return fs.existsSync(pages) ? pages : path.join(appDir, "src/pages");
}

function appRouterRoot(appDir: string): string {
	const app = path.join(appDir, "app");
	return fs.existsSync(app) ? app : path.join(appDir, "src/app");
}

function hasAppRouterPage(appDir: string, route: string): boolean {
	const root = appRouterRoot(appDir);
	const dir = route === "/" ? root : path.join(root, route.slice(1));
	for (const ext of PAGE_EXTENSIONS) {
		const file = path.join(dir, `page.${ext}`);
		if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return true;
	}
	return false;
}

// Only warm literal, local stylesheet links backed by a page in this checkout.
// Dynamic expressions and external links are left to the browser.
function stylesheets(pages: string): Set<string> {
	const paths = new Set<string>();
	try {
		const file = pageFile(pages, "_document");
		if (!file) return paths;
		const source = fs
			.readFileSync(file, "utf8")
			.replace(
				/\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>/gi,
				"",
			);
		for (const [link] of source.matchAll(/<link\s[^>]*>/gi)) {
			if (!/\srel\s*=\s*["']stylesheet["']/i.test(link)) continue;
			const href = link.match(
				/\shref\s*=\s*["'](\/[\w-]+(?:\/[\w-]+)*)["']/i,
			)?.[1];
			if (!href?.startsWith("/api/") || link.includes("{")) continue;
			const handler = pageFile(pages, href.slice(1));
			if (
				handler &&
				/["']text\/css[;'"]/i.test(fs.readFileSync(handler, "utf8"))
			) {
				paths.add(href);
			}
		}
	} catch {
		// A worktree may change while we read it.
	}
	return paths;
}

/**
 * Discover routes to warm from a Next app's `pages/` or `app/` directory:
 * the sign-in page (`/login`, else `/`), blocking local stylesheets from
 * `_document`, root `/` when distinct from `/login`, and optional catch-all
 * router shells (`[[...*]]`).
 */
export function discoverNextWarmPaths(appDir: string): AppWarmPath[] {
	const pagesDir = pageRoot(appDir);
	const appDirRoot = appRouterRoot(appDir);
	const hasPage = (route: string) =>
		Boolean(pageFile(pagesDir, route)) ||
		hasAppRouterPage(appDir, route === "index" ? "/" : `/${route}`);
	const login = hasPage("login") ? "/login" : "/";
	const shells = new Set<string>();

	const walkPages = (dir: string, segments: string[]) => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.isDirectory()) {
				if (entry.name === "api" && segments.length === 0) continue;
				if (entry.name.startsWith("[")) continue;
				walkPages(path.join(dir, entry.name), [...segments, entry.name]);
			} else if (OPTIONAL_CATCH_ALL.test(entry.name)) {
				shells.add(`/${segments.join("/")}`);
			}
		}
	};
	walkPages(pagesDir, []);

	const walkApp = (dir: string, segments: string[]) => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			if (entry.name === "api" && segments.length === 0) continue;
			if (entry.name.startsWith("(") && entry.name.endsWith(")")) {
				walkApp(path.join(dir, entry.name), segments);
				continue;
			}
			if (entry.name.startsWith("[[...")) {
				const childDir = path.join(dir, entry.name);
				try {
					if (fs.readdirSync(childDir).some((file) => APP_PAGE.test(file))) {
						shells.add(`/${segments.join("/")}`);
					}
				} catch {
					// Ignore unreadable directory.
				}
				continue;
			}
			if (entry.name.startsWith("[") || entry.name.startsWith("_")) continue;
			walkApp(path.join(dir, entry.name), [...segments, entry.name]);
		}
	};
	walkApp(appDirRoot, []);

	const afterSeed = stylesheets(pagesDir);
	if (hasPage("index")) afterSeed.add("/");
	for (const shell of shells) afterSeed.add(shell);
	afterSeed.delete(login);
	return [
		login,
		...Array.from(afterSeed, (route) => ({
			path: route,
			timing: "after-seed" as const,
		})),
	];
}

// Bound pages and APIs separately so learning pages never displaces API calls.
function limitHints(routes: string[]): string[] {
	let pages = 0;
	let apis = 0;
	return routes.filter((route) =>
		route.startsWith("/api/") ? apis++ < HINT_LIMIT : pages++ < HINT_LIMIT,
	);
}

/** Learned route hint store for a Next app under `~/.buncargo/cache/next-routes/`. */
export interface NextRouteHints {
	/** Read previously learned, still-valid route templates for this checkout. */
	read: () => string[];
	/** Observe newly compiled routes from Next's dev manifests and persist them. */
	observe: () => void;
}

function defaultHintsDir(): string {
	return path.join(os.homedir(), ".buncargo", "cache", "next-routes");
}

/**
 * Persist and read bounded Next route templates learned from dev manifests.
 * Never persists URLs, parameter values, or request bodies.
 */
export function createNextRouteHints(appDir: string): NextRouteHints {
	const pages = pageRoot(appDir);
	const dir = defaultHintsDir();
	const key = createHash("sha256")
		.update(path.basename(appDir))
		.digest("hex")
		.slice(0, 12);
	const file = path.join(dir, `${path.basename(appDir)}-${key}.json`);
	const pagesManifest = path.join(
		appDir,
		".next/dev/server/pages-manifest.json",
	);
	const warm = new Set(
		discoverNextWarmPaths(appDir).map((entry) =>
			typeof entry === "string" ? entry : entry.path,
		),
	);
	const eligible = (route: unknown): route is string =>
		typeof route === "string" &&
		route.length < 240 &&
		/^\/(?!_)[\w.[\]/-]+$/.test(route) &&
		!route
			.slice(1)
			.split("/")
			.some((part) => !part || part === "." || part === "..") &&
		!warm.has(route) &&
		!route.includes("[[...") &&
		Boolean(pageFile(pages, route.slice(1)));

	function read(): string[] {
		try {
			if (!fs.lstatSync(dir).isDirectory()) return [];
			const stat = fs.lstatSync(file);
			if (!stat.isFile() || stat.size > 4096) return [];
			const data = JSON.parse(fs.readFileSync(file, "utf8"));
			if (Array.isArray(data)) return limitHints(data.filter(eligible));
		} catch {
			// No route history on the first run.
		}
		return [];
	}

	let seen: string[] = [];
	const previous = read();

	function save(): void {
		const tmp = `${file}.${process.pid}.tmp`;
		try {
			const json = JSON.stringify(
				limitHints([...new Set([...seen, ...previous])]),
			);
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
			if (!fs.lstatSync(dir).isDirectory()) return;
			fs.writeFileSync(tmp, json, { mode: 0o600, flag: "wx" });
			try {
				fs.renameSync(tmp, file);
			} finally {
				fs.rmSync(tmp, { force: true });
			}
		} catch {
			// Read-only caches must not block dev.
		}
	}

	function observe(): void {
		try {
			const routes = Object.keys(
				JSON.parse(fs.readFileSync(pagesManifest, "utf8")),
			);
			const discovered = routes.filter(
				(route) => !seen.includes(route) && eligible(route),
			);
			const before = seen.length;
			seen = limitHints([...seen, ...discovered]);
			if (before !== seen.length) save();
		} catch {
			// Next may be replacing the manifest during compilation.
		}
	}

	return { observe, read };
}

/**
 * Ask Next 16's local `/_next/mcp` `compile_route` tool to compile routes
 * without executing page or API handlers. Fails quietly on older Next versions
 * or absent routes.
 */
export async function compileNextRoutes(
	routes: readonly string[],
	origin: string,
	callerSignal?: AbortSignal,
): Promise<void> {
	const [first, ...rest] = routes;
	if (!first) return;
	const timeout = AbortSignal.timeout(45_000);
	const signal = callerSignal ? anySignal(callerSignal, timeout) : timeout;
	const endpoint = `${origin.replace(/\/+$/, "")}/_next/mcp`;

	const compile = async (routeSpecifier: string): Promise<void> => {
		if (signal.aborted) return;
		try {
			const response = await fetch(endpoint, {
				method: "POST",
				redirect: "error",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "compile_route", arguments: { routeSpecifier } },
				}),
				signal,
			});
			await response.text();
		} catch {
			// A failed hint must not prevent warming the remaining routes.
		}
	};

	await compile(first);
	for (let i = 0; i < rest.length && !signal.aborted; i += HINT_LIMIT) {
		await Promise.all(rest.slice(i, i + HINT_LIMIT).map(compile));
	}
}
