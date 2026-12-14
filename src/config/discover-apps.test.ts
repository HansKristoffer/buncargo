import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTempDirs } from "../core/test-env.testing";
import { discoverApps, isDiscoveredApp } from "./discover-apps";

const tempDir = useTempDirs();

function repo(workspaces: Record<string, Record<string, string>>): string {
	const root = tempDir("buncargo-discover-");
	for (const [dir, scripts] of Object.entries(workspaces)) {
		mkdirSync(join(root, dir), { recursive: true });
		writeFileSync(join(root, dir, "package.json"), JSON.stringify({ scripts }));
	}
	return root;
}

describe("discoverApps", () => {
	it("makes a worker per workspace that has the script, with its prebuild", () => {
		const root = repo({
			"apps/extension-admin": {
				dev: "vite build --watch",
				build: "vite build",
			},
			"extensions/theme": { dev: "x" },
			"extensions/docs": { build: "x" },
			"apps/platform": { dev: "vite" },
		});
		const apps = discoverApps({
			root,
			globs: ["apps/extension-*", "extensions/*"],
			prebuild: "build",
		});
		expect(Object.keys(apps)).toEqual(["extension-admin", "theme"]);
		expect(apps["extension-admin"]).toMatchObject({
			kind: "worker",
			devCommand: "bun run dev",
			cwd: "apps/extension-admin",
			prebuild: "bun run build",
			buildCommand: "bun run build",
		});
		// No build script: no prebuild to run.
		expect(apps.theme).not.toHaveProperty("prebuild");
		expect(isDiscoveredApp(apps.theme)).toBe(true);
		// The marker survives the spreads a config goes through.
		expect(isDiscoveredApp({ ...apps.theme } as never)).toBe(true);
	});

	it.each(["bun", "npm", "pnpm", "yarn"] as const)(
		"uses %s for every discovered command and preserves script names",
		(runner) => {
			const root = repo({
				"apps/web": { "dev with spaces": "x", "prepare;echo": "x", build: "x" },
			});
			const app = discoverApps({
				root,
				globs: ["apps/*"],
				runner,
				script: "dev with spaces",
				prebuild: "prepare;echo",
			}).web;
			expect(app?.devCommand).toBe(`${runner} run 'dev with spaces'`);
			expect(app?.prebuild).toBe(`${runner} run 'prepare;echo'`);
			expect(app?.buildCommand).toBe(`${runner} run build`);
		},
	);

	it("gives servers consecutive ports", () => {
		const root = repo({ "svc/a": { dev: "x" }, "svc/b": { dev: "x" } });
		const apps = discoverApps({
			root,
			globs: ["svc/*"],
			kind: "server",
			port: 4000,
		});
		expect(
			Object.values(apps).map((app) => ("port" in app ? app.port : 0)),
		).toEqual([4000, 4001]);
	});

	it("refuses two workspaces that would share an app name", () => {
		const root = repo({ "a/theme": { dev: "x" }, "b/theme": { dev: "x" } });
		expect(() => discoverApps({ root, globs: ["a/*", "b/*"] })).toThrow(
			'a/theme and b/theme both become app "theme"',
		);
	});

	it("scopes ** globs to their static prefix and skips build/cache directories", () => {
		const root = repo({
			"extensions/nested/theme": { dev: "x" },
			"extensions/dist/stale": { dev: "x" },
			"extensions/.next/cache-pkg": { dev: "x" },
			"other/ignored": { dev: "x" },
		});
		const apps = discoverApps({
			root,
			globs: ["extensions/**", "extensions/nested/**"],
		});
		expect(Object.keys(apps)).toEqual(["theme"]);
	});
});
