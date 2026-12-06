import { describe, expect, it } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveApps } from "../../config/resolve";
import { until, useTempDirs } from "../test-env.testing";
import { compileIgnoreMatcher } from "./app-watch";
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
				{},
				{},
				{ verbose: false, waitForExit: false, output },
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
