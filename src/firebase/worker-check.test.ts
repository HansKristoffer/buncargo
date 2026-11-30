import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	descendantRows,
	parseProcessTable,
} from "../core/process/process-table";
import { REGISTRY_VERSION } from "../core/run-registry";
import { runEntry } from "../core/run-registry.testing";
import { useTempHome } from "../core/test-env.testing";
import type { CheckContext } from "../types";
import {
	FUNCTIONS_WORKER_WARN_AT,
	functionsWorkersCheck,
	functionsWorkersOf,
	functionsWorkersOutcome,
} from "./worker-check";

const RUNTIME =
	"/usr/bin/node /work/node_modules/firebase-tools/lib/emulator/functionsEmulatorRuntime";

/** A suite (pid 100) with `workers` workers of 900 MiB, and a stranger's. */
function listing(workers: number): string {
	const lines = [
		"    1     0   1000 /sbin/init",
		"  100     1  50000 /bin/zsh -c exec firebase emulators:start",
		"  101   100 300000 node /work/node_modules/.bin/firebase emulators:start",
		"  102   101 800000 java -jar cloud-firestore-emulator.jar",
		` 900     1 921600 ${RUNTIME}`,
	];
	for (let i = 0; i < workers; i++) {
		lines.push(` ${200 + i}   101 921600 ${RUNTIME}`);
	}
	return `${lines.join("\n")}\n`;
}

const home = useTempHome("all");

describe("process table", () => {
	it("parses Linux and macOS ps columns, and walks a tree", () => {
		// macOS pads differently and keeps spaces inside the command.
		const table = parseProcessTable(
			"  1 0 10 /sbin/launchd\n 42     1  2048 /Applications/My App.app/Contents/MacOS/My App --flag\n",
		);
		expect(table).toEqual([
			{ pid: 1, ppid: 0, rssKb: 10, command: "/sbin/launchd" },
			{
				pid: 42,
				ppid: 1,
				rssKb: 2048,
				command: "/Applications/My App.app/Contents/MacOS/My App --flag",
			},
		]);
		const long = `/Users/someone/${"deep/".repeat(40)}node_modules/firebase-tools/lib/emulator/functionsEmulatorRuntime`;
		expect(parseProcessTable(`7 1 5 ${long}\n`)[0]?.command).toBe(long);
		const suite = parseProcessTable(listing(2));
		expect(
			descendantRows(suite, 100)
				.map((row) => row.pid)
				.sort(),
		).toEqual([101, 102, 200, 201]);
	});
});

describe("functions workers", () => {
	it("counts only the suite's functions runtime processes and their memory", () => {
		expect(functionsWorkersOf(parseProcessTable(listing(21)), 100)).toEqual({
			count: 21,
			rssKb: 21 * 921600,
		});
	});

	it("warns above the threshold with the count, memory and inspectFunctions' trade-offs", () => {
		expect(
			functionsWorkersOutcome({ count: FUNCTIONS_WORKER_WARN_AT, rssKb: 1 }),
		).toBe(true);
		const outcome = functionsWorkersOutcome({ count: 21, rssKb: 21 * 921600 });
		expect(outcome).toMatchObject({ ok: false, severity: "warning" });
		const detail = (outcome as { detail: string }).detail;
		expect(detail).toContain("21 Functions emulator workers hold 18.5 GB");
		expect(detail).toContain("firebase({ inspectFunctions: true })");
		expect(detail).toContain("one execution at a time");
	});

	it("reads the process table only for a live suite, and never when it runs one worker", async () => {
		const ctx = { root: "/work/app" } as CheckContext;
		let reads = 0;
		const table = async () => {
			reads++;
			return parseProcessTable(listing(8));
		};

		const idle = functionsWorkersCheck({
			appName: "firebase",
			inspecting: () => false,
			suitePids: async () => [],
			processTable: table,
		});
		expect(await idle.check(ctx)).toBe(true);
		expect(reads).toBe(0);

		const inspecting = functionsWorkersCheck({
			appName: "firebase",
			inspecting: () => true,
			suitePids: async () => [100],
			processTable: table,
		});
		expect(await inspecting.check(ctx)).toBe(true);
		expect(reads).toBe(0);

		const live = functionsWorkersCheck({
			appName: "firebase",
			inspecting: () => false,
			suitePids: async (root, app) =>
				root === "/work/app" && app === "firebase" ? [100] : [],
			processTable: table,
		});
		expect(live.fast).toBe(false);
		expect(await live.check(ctx)).toMatchObject({ ok: false });
		expect(reads).toBe(1);
	});

	it("finds the suite's pid in a live run of this checkout only", async () => {
		const suite = (pid: number) => ({
			name: "firebase",
			port: 4000,
			url: "http://127.0.0.1:4000",
			loopbackUrl: "http://127.0.0.1:4000",
			pid,
			stopDescendants: true,
			status: "ready" as const,
		});
		mkdirSync(join(home(), ".buncargo"), { recursive: true });
		writeFileSync(
			join(home(), ".buncargo", "runs.json"),
			JSON.stringify({
				version: REGISTRY_VERSION,
				runs: [
					runEntry({
						sessionId: "live",
						root: "/work/app",
						pid: process.pid,
						apps: [suite(100)],
					}),
					runEntry({
						sessionId: "dead",
						root: "/work/app",
						apps: [suite(300)],
					}),
					runEntry({
						sessionId: "other",
						root: "/work/other",
						pid: process.pid,
						apps: [suite(400)],
					}),
				],
			}),
		);
		const asked: number[][] = [];
		const check = functionsWorkersCheck({
			appName: "firebase",
			inspecting: () => false,
			processTable: async () => parseProcessTable(listing(8)),
		});
		const outcome = await check.check({ root: "/work/app" } as CheckContext);
		expect(outcome).toMatchObject({ ok: false });
		expect((outcome as { detail: string }).detail).toContain(
			"8 Functions emulator workers",
		);
		expect(
			await functionsWorkersCheck({
				appName: "firebase",
				inspecting: () => false,
				processTable: async () => {
					asked.push([]);
					return parseProcessTable(listing(8));
				},
			}).check({ root: "/work/none" } as CheckContext),
		).toBe(true);
		expect(asked).toEqual([]);
	});
});
