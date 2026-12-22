import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import {
	envWith,
	useTempDirs,
	useTempHome,
	withEnv,
} from "../core/test-env.testing";
import { lookupOnPath } from "../core/tool-binary";
import { nextAssetPath } from "./app";
import { restoreNextEnvIfChanged } from "./next-env-guard";
import { prepareTurbopackCache } from "./turbopack-cache";
import {
	compileNextRoutes,
	createNextRouteHints,
	discoverNextWarmPaths,
} from "./warm";

const localRequire = createRequire(import.meta.url);
const faReexportLoader = localRequire("./assets/fa-reexport-loader.cjs") as (
	this: { getOptions: () => { packages: string[] } },
	source: string,
) => string;
const adapter = (await import(nextAssetPath("dev-adapter.mjs"))).default as {
	modifyConfig: (
		config: Record<string, unknown>,
		ctx: { phase: string; nextVersion?: string },
	) => {
		experimental?: Record<string, unknown>;
		modularizeImports?: Record<string, unknown>;
		turbopack?: { rules?: Record<string, unknown> };
	};
};

const home = useTempHome("all");
const tempDir = useTempDirs();
const savedCwd = process.cwd();

afterEach(() => {
	process.chdir(savedCwd);
});

describe("Next dev adapter & FontAwesome re-export loader", () => {
	it("modularizes fa* icon re-exports while preserving type and non-fa exports", () => {
		const sample = `
export {
  faRotate as autoOrdersIcons,
  faPause,
  type IconDefinition,
  prefix,
} from "@fortawesome/pro-regular-svg-icons";
export { faCheck } from "@fortawesome/uninstalled-svg-icons";
`;
		const out = faReexportLoader.call(
			{
				getOptions: () => ({
					packages: ["@fortawesome/pro-regular-svg-icons"],
				}),
			},
			sample,
		);
		expect(out).toContain(
			'export { faRotate as autoOrdersIcons } from "@fortawesome/pro-regular-svg-icons/faRotate";',
		);
		expect(out).toContain(
			'export { faPause } from "@fortawesome/pro-regular-svg-icons/faPause";',
		);
		expect(out).toContain(
			'export { type IconDefinition, prefix } from "@fortawesome/pro-regular-svg-icons";',
		);
		expect(out).toContain(
			'export { faCheck } from "@fortawesome/uninstalled-svg-icons";',
		);
	});

	it("discovers hoisted icon packs, enables Rust React Compiler on 16.3+, and honors BUNCARGO_NEXT_STOCK=1", () => {
		const root = tempDir("buncargo-next-adapter-");
		writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
		mkdirSync(join(root, "node_modules/@fortawesome/free-solid-svg-icons"), {
			recursive: true,
		});
		writeFileSync(
			join(root, "node_modules/@fortawesome/free-solid-svg-icons/package.json"),
			JSON.stringify({
				name: "@fortawesome/free-solid-svg-icons",
				exports: { "./*": "./*.js" },
			}),
		);
		const appDir = join(root, "apps/web");
		mkdirSync(appDir, { recursive: true });
		process.chdir(appDir);

		const modified = withEnv({ BUNCARGO_NEXT_STOCK: undefined }, () =>
			adapter.modifyConfig(
				{ reactCompiler: true },
				{ phase: "phase-development-server", nextVersion: "16.4.5" },
			),
		);
		expect(modified.experimental?.turbopackRustReactCompiler).toBe(true);
		expect(
			modified.modularizeImports?.["@fortawesome/free-solid-svg-icons"],
		).toBeDefined();
		expect(modified.turbopack?.rules?.["*.tsx"]).toBeDefined();

		const stock = withEnv({ BUNCARGO_NEXT_STOCK: "1" }, () =>
			adapter.modifyConfig(
				{ reactCompiler: true },
				{ phase: "phase-development-server", nextVersion: "16.4.5" },
			),
		);
		expect(stock.experimental).toBeUndefined();
		expect(stock.modularizeImports).toBeUndefined();
	});
});

describe("Tailwind and Autoprefixer cache", () => {
	/** An app with stand-ins that show in the CSS when they ran, and on what. */
	function cssApp(at = "."): string {
		const app = join(tempDir("buncargo-next-css-"), at);
		const files = {
			"tailwind.config.js": "",
			"node_modules/tailwindcss/package.json": '{ "version": "3.4.17" }',
			"node_modules/tailwindcss/index.js": `
				const { readFileSync } = require("node:fs");
				const file = require("node:path").resolve("tailwind.config.js");
				const build = (root, result) => {
					result.messages.push({ type: "dependency", file });
					const name = readFileSync("notes.mdx", "utf8");
					root.walkAtRules("tailwind", (rule) => rule.replaceWith(\`.\${name} {}\`));
				};
				module.exports = () => ({ postcssPlugin: "tailwindcss", plugins: [build] });`,
			"node_modules/tailwindcss/lib/processTailwindFeatures.js":
				"exports.default = () => {};",
			"node_modules/tailwindcss/lib/lib/expandTailwindAtRules.js":
				"exports.default = () => {};",
			"node_modules/tailwindcss/lib/lib/defaultExtractor.js":
				"exports.defaultExtractor = () => () => [];",
			"node_modules/autoprefixer/package.json": '{ "version": "10.4.21" }',
			"node_modules/autoprefixer/index.js": `
				let runs = 0;
				module.exports = (options) => ({
					postcssPlugin: "autoprefixer",
					prepare: () => ({
						OnceExit: (root) => void root.append(\`.run-\${++runs}-\${options?.grid} {}\`),
					}),
				});`,
		};
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(app, path)), { recursive: true });
			writeFileSync(join(app, path), text);
		}
		const vite = dirname(Bun.resolveSync("vite", import.meta.dir));
		const postcss = dirname(Bun.resolveSync("postcss/package.json", vite));
		symlinkSync(postcss, join(app, "node_modules/postcss"), "dir");
		return app;
	}

	/**
	 * What `steps` return in one PostCSS worker, which the cache knows by its
	 * name and which, like Next's, makes its plugins once.
	 */
	function inWorker(app: string, steps: string, env = {}): unknown {
		writeFileSync(
			join(app, "transforms_postcss.cjs"),
			`const { writeFileSync } = require("node:fs");
			const postcss = require("postcss");
			const notes = (text) => writeFileSync("notes.mdx", text);
			const plugins = (options) => [
				require("tailwindcss")(),
				require("autoprefixer")(options),
			];
			const [plain, grid] = [plugins(), plugins({ grid: true })];
			const css = async (source, used = plain) =>
				(await postcss(used).process(source, { from: "a.css" })).css;
			(async () => console.log(JSON.stringify(await (async () => { ${steps} })())))();`,
		);
		const cache = nextAssetPath("tailwind-cache.cjs");
		const worker = Bun.spawnSync(
			["node", "--require", cache, "transforms_postcss.cjs"],
			{
				cwd: app,
				env: envWith({
					BUNCARGO_TAILWIND_CACHE_DIR: join(app, "cache"),
					...env,
				}),
			},
		);
		expect(worker.stderr.toString()).toBe("");
		return JSON.parse(worker.stdout.toString());
	}

	// It called a `Once` Autoprefixer 10 has not got: no CSS was ever prefixed.
	it("runs Autoprefixer once, then serves what it made", () => {
		if (!lookupOnPath("node")) return;
		expect(
			inWorker(cssApp(), 'return [await css(".a {}"), await css(".a {}")];'),
		).toEqual([".a {}.run-1-undefined {}", ".a {}.run-1-undefined {}"]);
	});

	// Content that is not JS or TS has no token cache, and its stylesheet was
	// kept by its source alone: a class new in an .mdx file never showed.
	it("builds a stylesheet again when content outside the token cache changed", () => {
		if (!lookupOnPath("node")) return;
		expect(
			inWorker(
				cssApp(),
				`notes("one"); const one = await css("@tailwind utilities;");
				notes("two"); return [one, await css("@tailwind utilities;")];`,
			),
		).toEqual([
			expect.stringContaining(".one"),
			expect.stringContaining(".two"),
		]);
	});

	it("runs Autoprefixer again for other browsers", () => {
		if (!lookupOnPath("node")) return;
		const app = cssApp();
		const steps = 'await css(".b {}"); return css(".a {}");';
		inWorker(app, 'return css(".a {}");');
		expect(inWorker(app, steps)).toContain(".run-1");

		writeFileSync(join(app, "browserslist"), "chrome 100");
		expect(inWorker(app, steps)).toContain(".run-2");
		expect(inWorker(app, steps, { BROWSERSLIST: "chrome 1" })).toContain(
			".run-2",
		);
	});

	it("runs Autoprefixer again for a browser list between the app and the root", () => {
		if (!lookupOnPath("node")) return;
		const app = cssApp("apps/web");
		mkdirSync(join(app, "../../.git"));
		inWorker(app, 'return css(".a {}");');
		writeFileSync(join(app, "../.browserslistrc"), "chrome 100");
		expect(inWorker(app, 'await css(".b {}"); return css(".a {}");')).toContain(
			".run-2",
		);
	});

	it("keeps Autoprefixer's options apart", () => {
		if (!lookupOnPath("node")) return;
		expect(
			inWorker(
				cssApp(),
				`notes("one"); await css("@tailwind base;"); await css("@tailwind base;");
				return css("@tailwind base;", grid);`,
			),
		).toContain("-true");
	});
});

describe("next-env.d.ts guard", () => {
	it("restores generated dev type imports while preserving authored lines and branch commits", () => {
		const root = tempDir("buncargo-next-env-");
		const filePath = join(root, "next-env.d.ts");
		const original = '/// <reference types="next" />\n';
		const generated = `${original}import "./.next/dev/types/routes.d.ts";\n`;
		const guard = {
			filePath,
			content: original,
			isClean: true,
			restoring: false,
			watcher: null,
			debounceTimer: null,
		};
		const git = (...args: string[]) =>
			execFileSync("git", args, { cwd: root, stdio: "ignore" });
		git("init", "--quiet");
		writeFileSync(filePath, original);
		git("add", "next-env.d.ts");

		writeFileSync(filePath, generated);
		restoreNextEnvIfChanged(guard);
		expect(readFileSync(filePath, "utf8")).toBe(original);

		const authored = `${generated}declare const custom: boolean;\n`;
		writeFileSync(filePath, authored);
		restoreNextEnvIfChanged(guard);
		expect(readFileSync(filePath, "utf8")).toBe(authored);
	});
});

describe("Next warm discovery, route hints, and MCP compile_route", () => {
	it("discovers /login, blocking local CSS, root, and catch-all shells across Pages and App Router", () => {
		const appDir = tempDir("buncargo-next-warm-");
		mkdirSync(join(appDir, "pages/t"), { recursive: true });
		mkdirSync(join(appDir, "pages/api"), { recursive: true });
		writeFileSync(join(appDir, "pages/login.tsx"), "export default () => null");
		writeFileSync(join(appDir, "pages/index.tsx"), "export default () => null");
		writeFileSync(
			join(appDir, "pages/t/[[...rest]].tsx"),
			"export default () => null",
		);
		writeFileSync(
			join(appDir, "pages/_document.tsx"),
			`<link rel="stylesheet" href="/api/theme" />`,
		);
		writeFileSync(
			join(appDir, "pages/api/theme.ts"),
			`res.setHeader("Content-Type", "text/css");`,
		);

		expect(discoverNextWarmPaths(appDir)).toEqual([
			"/login",
			{ path: "/api/theme", timing: "after-seed" },
			{ path: "/", timing: "after-seed" },
			{ path: "/t", timing: "after-seed" },
		]);
	});

	it("learns route templates from pages-manifest and compiles them via /_next/mcp", async () => {
		const appDir = tempDir("buncargo-next-hints-");
		mkdirSync(join(appDir, "pages/dashboard"), { recursive: true });
		mkdirSync(join(appDir, ".next/dev/server"), { recursive: true });
		writeFileSync(join(appDir, "pages/login.tsx"), "export default () => null");
		writeFileSync(
			join(appDir, "pages/dashboard/settings.tsx"),
			"export default () => null",
		);
		writeFileSync(
			join(appDir, ".next/dev/server/pages-manifest.json"),
			JSON.stringify({
				"/login": "pages/login.js",
				"/dashboard/settings": "pages/dashboard/settings.js",
				"/_app": "pages/_app.js",
			}),
		);

		const hints = createNextRouteHints(appDir);
		hints.observe();
		expect(hints.read()).toEqual(["/dashboard/settings"]);
		// `os.homedir()` kept the HOME bun started with: every test run left a
		// file in the developer's own `~/.buncargo`.
		expect(readdirSync(join(home(), ".buncargo/cache/next-routes"))).toEqual([
			expect.stringContaining("buncargo-next-hints-"),
		]);

		const compiled: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const body = (await req.json()) as {
					params?: { arguments?: { routeSpecifier?: string } };
				};
				if (body.params?.arguments?.routeSpecifier) {
					compiled.push(body.params.arguments.routeSpecifier);
				}
				return Response.json({ ok: true });
			},
		});
		try {
			await compileNextRoutes(
				["/dashboard/settings"],
				`http://127.0.0.1:${server.port}`,
			);
			expect(compiled).toEqual(["/dashboard/settings"]);
		} finally {
			server.stop(true);
		}
	});
});

describe("cross-worktree Turbopack cache", () => {
	it("seeds a clean worktree from a published ancestor snapshot", async () => {
		const repo = tempDir("buncargo-turbo-repo-");
		const git = (cwd: string, ...args: string[]) =>
			execFileSync("git", args, { cwd, stdio: "ignore" });
		git(repo, "init", "--quiet");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "user.name", "Test");
		writeFileSync(join(repo, "bun.lock"), "{}\n");
		mkdirSync(join(repo, "apps/web/pages"), { recursive: true });
		mkdirSync(join(repo, "apps/web/node_modules/next"), { recursive: true });
		writeFileSync(
			join(repo, "apps/web/package.json"),
			JSON.stringify({ name: "web" }),
		);
		writeFileSync(
			join(repo, "apps/web/pages/login.tsx"),
			"export default () => null",
		);
		writeFileSync(join(repo, ".gitignore"), "node_modules/\n.next/\n");
		git(repo, "add", ".");
		git(repo, "commit", "--quiet", "-m", "init");

		const appDir = join(repo, "apps/web");
		writeFileSync(
			join(appDir, "node_modules/next/package.json"),
			JSON.stringify({ name: "next", version: "16.4.5" }),
		);

		const adapterPath = nextAssetPath("dev-adapter.mjs");
		const onWarm = prepareTurbopackCache(appDir, {
			adapterPath,
			warmPaths: ["/login"],
		});
		expect(onWarm).toBeDefined();
		expect(readdirSync(join(home(), ".buncargo/cache/next"))).toHaveLength(1);

		// Simulate Turbopack flushing a settled SST commit.
		const dbDir = join(appDir, ".next/dev/cache/turbopack/v16.4.5-deadbeef");
		mkdirSync(dbDir, { recursive: true });
		writeFileSync(
			join(dbDir, "CURRENT"),
			JSON.stringify({
				commit_time: new Date().toISOString(),
				max_sequence_number: 2,
			}),
		);
		writeFileSync(join(dbDir, "000001.sst"), "sst-payload");
		const past = new Date(Date.now() - 10_000);
		utimesSync(join(dbDir, "CURRENT"), past, past);
		utimesSync(dbDir, past, past);

		// Confirm `prepareTurbopackCache` skips when local cache already exists.
		expect(
			prepareTurbopackCache(appDir, { adapterPath, warmPaths: ["/login"] }),
		).toBeUndefined();
	});
});
