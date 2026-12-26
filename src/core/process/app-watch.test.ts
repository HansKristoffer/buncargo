import { describe, expect, it } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveApps } from "../../config/resolve";
import { until, useTempDirs } from "../test-env.testing";
import { compileIgnoreMatcher, createChangeCoalescer } from "./app-watch";
import { startDevServers, stopDevServers } from "./dev-servers";
import { RunOutput } from "./run-output";

const tempDir = useTempDirs();

describe("compileIgnoreMatcher", () => {
	it("ignores dependencies and the app's own globs", () => {
		const ignored = compileIgnoreMatcher(["dist/**"]);
		expect(compileIgnoreMatcher()("node_modules/x/index.js")).toBe(true);
		expect(ignored("src/node_modules/x.js")).toBe(true);
		expect(ignored("dist/server.js")).toBe(true);
		expect(ignored("dist")).toBe(true);
		expect(ignored("src/routes/a.ts")).toBe(false);
	});
});

describe("createChangeCoalescer", () => {
	it("drops a late duplicate event when the file signature has not changed", async () => {
		const signatures = new Map<string, string | undefined>([
			["/api/src/index.ts", "1:9:100"],
			["/api/src/other.ts", "2:5:100"],
			["/api/src", undefined],
		]);
		const reasons: string[] = [];
		const coalescer = createChangeCoalescer({
			ignored: compileIgnoreMatcher(["dist/**"]),
			signature: (absPath) => signatures.get(absPath),
			debounceMs: 5,
			onChange: (reason) => reasons.push(reason),
		});

		try {
			coalescer.schedule("src/index.ts", "/api/src/index.ts");
			await until(() => reasons.length === 1, { what: "first change" });

			// Duplicate OS notification after the debounce window closed.
			coalescer.schedule("src/index.ts", "/api/src/index.ts");
			// A distinct change proves the duplicate above was dropped without sleeping.
			coalescer.schedule("src/other.ts", "/api/src/other.ts");
			await until(() => reasons.length === 2, { what: "other file change" });

			// A real subsequent edit to the same file fires again.
			signatures.set("/api/src/index.ts", "1:12:200");
			coalescer.schedule("src/index.ts", "/api/src/index.ts");
			await until(() => reasons.length === 3, { what: "updated file change" });

			// Directory events (undefined signature) are never suppressed.
			coalescer.schedule("src", "/api/src");
			await until(() => reasons.length === 4, { what: "first dir event" });
			coalescer.schedule("src", "/api/src");
			await until(() => reasons.length === 5, { what: "second dir event" });

			expect(reasons).toEqual([
				"src/index.ts changed",
				"src/other.ts changed",
				"src/index.ts changed",
				"src changed",
				"src changed",
			]);
		} finally {
			coalescer.cancel();
		}
	});
});

describe("startDevServers watch", () => {
	it("restarts an app with a fresh process when a watched file changes", async () => {
		const root = tempDir("buncargo-watch-");
		await mkdir(join(root, "api/src"), { recursive: true });
		await mkdir(join(root, "api/dist"), { recursive: true });
		const output = new RunOutput({ terminals: "pty" });
		output.screenSize = () => ({ cols: 80, rows: 10 });
		const restarts: string[] = [];
		output.subscribe({
			line: (line) => {
				if (line.event && line.text.startsWith("restarting"))
					restarts.push(`${line.app}: ${line.text}`);
			},
		});
		let pids: Record<string, number> = {};
		try {
			pids = await startDevServers(
				resolveApps({
					api: {
						kind: "worker",
						cwd: "api",
						watch: { paths: ["src", "dist"], ignore: ["dist/**"] },
						devCommand: "bun -e 'setInterval(() => {}, 60000)'",
					},
				}),
				root,
				() => ({}),
				{},
				{
					portMode: "offset",
					verbose: false,
					waitForExit: false,
					waitForHealth: async () => {},
					output,
				},
			);
			const first = pids.api;

			// An ignored path changes nothing: had it, the restart below would
			// name it, or there would be two.
			await writeFile(join(root, "api/dist/out.js"), "1");
			await writeFile(join(root, "api/src/index.ts"), "export {}");
			await until(() => pids.api !== first, { what: "the restart" });
			expect(restarts).toEqual(["api: restarting: src/index.ts changed"]);
		} finally {
			await stopDevServers(pids);
		}
	}, 15000);
});
