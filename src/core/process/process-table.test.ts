import { describe, expect, it } from "bun:test";
import { until } from "../test-env.testing";
import { readDescendantRows } from "./process-table";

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
