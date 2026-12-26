import { describe, expect, it } from "bun:test";
import { until } from "../test-env.testing";
import {
	descendantRows,
	parseProcessTable,
	parseStatusRssKb,
	readDescendantRows,
} from "./process-table";

describe("process table", () => {
	it("parses Linux and macOS ps columns, and walks a tree", () => {
		// macOS pads differently and keeps spaces inside the command.
		const table = parseProcessTable(
			"  1 0 10 /sbin/launchd\n 42     1  2048 /Applications/My App.app/Contents/MacOS/My App --flag\n 43 42 5 child\n 44 1 5 other\n",
		);
		expect(table.slice(0, 2)).toEqual([
			{ pid: 1, ppid: 0, rssKb: 10, command: "/sbin/launchd" },
			{
				pid: 42,
				ppid: 1,
				rssKb: 2048,
				command: "/Applications/My App.app/Contents/MacOS/My App --flag",
			},
		]);
		expect(descendantRows(table, 42).map((row) => row.pid)).toEqual([43]);
		expect(descendantRows(table, 1)).toHaveLength(3);
	});

	it("reads a process's resident memory from /proc status", () => {
		expect(parseStatusRssKb("Name:\tnode\nVmRSS:\t  921600 kB\n")).toBe(921600);
		expect(parseStatusRssKb("Name:\tzombie\n")).toBe(0);
	});
});

describe("readDescendantRows", () => {
	it("reads a live child's command line and memory", async () => {
		const child = Bun.spawn(["sleep", "30"], { stdout: "ignore" });
		try {
			// Between its fork and its exec it still has this process's command.
			const row = await until(async () => {
				const rows = await readDescendantRows(process.pid);
				return rows?.find(
					({ pid, command }) => pid === child.pid && command === "sleep 30",
				);
			});
			expect(row.ppid).toBe(process.pid);
			expect(row.rssKb).toBeGreaterThan(0);
		} finally {
			child.kill();
			await child.exited;
		}
	});

	it("finds nothing below a process that has exited", async () => {
		const child = Bun.spawn(["true"]);
		await child.exited;
		expect(await readDescendantRows(child.pid)).toEqual([]);
	});
});
