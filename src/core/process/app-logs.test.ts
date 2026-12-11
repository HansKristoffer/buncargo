import { describe, expect, it } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTempDirs } from "../test-env.testing";
import { readLogLines } from "./app-logs";

const tempDir = useTempDirs();

describe("readLogLines", () => {
	it("reads complete lines from an offset, and a line still being written on the next read", () => {
		const file = join(tempDir("buncargo-log-lines-"), "api.log");
		writeFileSync(
			file,
			"2026-12-11T09:00:00.000Z first\n2026-12-11T09:00:01.000Z sec",
		);
		const first = readLogLines(file);
		expect(first.lines).toEqual([
			{ time: "2026-12-11T09:00:00.000Z", text: "first" },
		]);

		appendFileSync(file, "ond\n");
		expect(readLogLines(file, first.offset).lines).toEqual([
			{ time: "2026-12-11T09:00:01.000Z", text: "second" },
		]);
	});

	it("starts over on a rotated file, and drops the cut line of a capped first read", () => {
		const file = join(tempDir("buncargo-log-lines-"), "api.log");
		writeFileSync(
			file,
			"2026-12-11T09:00:00.000Z aaaa\n2026-12-11T09:00:01.000Z bbbb\n",
		);
		expect(readLogLines(file, 0, { tailBytes: 40 }).lines).toEqual([
			{ time: "2026-12-11T09:00:01.000Z", text: "bbbb" },
		]);

		writeFileSync(file, "2026-12-11T09:00:02.000Z new\n");
		expect(readLogLines(file, 1_000).lines).toEqual([
			{ time: "2026-12-11T09:00:02.000Z", text: "new" },
		]);
	});
});
