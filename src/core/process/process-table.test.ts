import { describe, expect, it } from "bun:test";
import { readDescendantRows } from "./process-table";

describe("readDescendantRows", () => {
	it("reads a live child's command line and memory", async () => {
		const child = Bun.spawn(["sleep", "30"], { stdout: "ignore" });
		try {
			const rows = await readDescendantRows(process.pid);
			const row = rows?.find((candidate) => candidate.pid === child.pid);
			expect(row).toMatchObject({ ppid: process.pid, command: "sleep 30" });
			expect(row?.rssKb).toBeGreaterThan(0);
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
