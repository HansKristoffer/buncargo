import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	descendantRows,
	parseProcessTable,
	parseStatusRssKb,
	readDescendantRows,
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
	liveSuitePids,
} from "./worker-check";

const WORKER_ARG = "functionsEmulatorRuntime";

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
		const suite = descendantRows(parseProcessTable(listing(21)), 100);
		expect(functionsWorkersOf(suite)).toEqual({
			count: 21,
			rssKb: 21 * 921600,
		});
	});

	it("counts a live worker below a suite, with its memory", async () => {
		// The suite is this test process; the worker names the runtime script.
		const worker = Bun.spawn(
			[process.execPath, "-e", "setInterval(() => {}, 1000)", WORKER_ARG],
			{ stdout: "ignore" },
		);
		try {
			const deadline = performance.now() + 5_000;
			let workers = { count: 0, rssKb: 0 };
			while (workers.count === 0 && performance.now() < deadline) {
				workers = functionsWorkersOf(
					(await readDescendantRows(process.pid)) ?? [],
				);
			}
			expect(workers.count).toBe(1);
			expect(workers.rssKb).toBeGreaterThan(0);
		} finally {
			worker.kill();
			await worker.exited;
		}
	});

	it("reads a process's resident memory from /proc status", () => {
		expect(parseStatusRssKb("Name:\tnode\nVmRSS:\t  921600 kB\n")).toBe(921600);
		expect(parseStatusRssKb("Name:\tzombie\n")).toBe(0);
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

	it("passes without reading anything when the suite runs one worker", async () => {
		const check = functionsWorkersCheck({
			appName: "firebase",
			inspecting: () => true,
		});
		expect(check.fast).toBe(false);
		expect(await check.check({ root: "/work/app" } as CheckContext)).toBe(true);
	});

	it("takes the pid of a live, running suite that stops its descendants", () => {
		const suite = (pid: number, extra: object = {}) => ({
			name: "firebase",
			port: 4000,
			url: "http://127.0.0.1:4000",
			loopbackUrl: "http://127.0.0.1:4000",
			pid,
			stopDescendants: true,
			status: "ready" as const,
			...extra,
		});
		const live = runEntry({
			sessionId: "live",
			apps: [
				suite(100),
				suite(101, { status: "stopped" }),
				suite(102, { stopDescendants: false }),
				{ ...suite(103), name: "web" },
			],
		});
		const dead = runEntry({ sessionId: "dead", apps: [suite(300)] });
		expect(
			liveSuitePids([live, dead], (run) => run === live, "firebase"),
		).toEqual([100]);
	});

	it("finds no suite, and passes, in a checkout with no live run", async () => {
		mkdirSync(join(home(), ".buncargo"), { recursive: true });
		writeFileSync(
			join(home(), ".buncargo", "runs.json"),
			JSON.stringify({
				version: REGISTRY_VERSION,
				runs: [runEntry({ sessionId: "other", root: "/work/other" })],
			}),
		);
		const check = functionsWorkersCheck({
			appName: "firebase",
			inspecting: () => false,
		});
		expect(await check.check({ root: "/work/none" } as CheckContext)).toBe(
			true,
		);
	});
});
