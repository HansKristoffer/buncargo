import { describe, expect, it } from "bun:test";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { useTempDirs } from "../test-env.testing";
import { AppLogs, pruneDetachedFiles, readLogLines } from "./app-logs";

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

describe("pruneDetachedFiles", () => {
	/** A pid that has exited: its run is over. */
	async function deadPid(): Promise<number> {
		const child = Bun.spawn(["true"]);
		await child.exited;
		return child.pid;
	}

	function logsDir() {
		const root = tempDir("buncargo-prune-");
		const logs = join(root, ".buncargo", "logs");
		mkdirSync(logs, { recursive: true });
		return { root, logs };
	}

	/** Write `name` last modified at `mtimeMs`. */
	function file(logs: string, name: string, mtimeMs: number): string {
		const path = join(logs, name);
		writeFileSync(path, "{}");
		utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
		return path;
	}

	// The parent polls every 250ms: a child that wrote its report and died
	// lost it to a second `dev --detach` pruning in between.
	it("keeps a dead run's report for a minute, for its parent to read", async () => {
		const { root, logs } = logsDir();
		const now = Date.now();
		const pid = await deadPid();
		const fresh = file(logs, `detached-report-${pid}.json`, now - 1_000);
		pruneDetachedFiles(root, now);
		expect(existsSync(fresh)).toBe(true);
		pruneDetachedFiles(root, now + 60_000);
		expect(existsSync(fresh)).toBe(false);
	});

	it("keeps a live run's report however old", async () => {
		const { root, logs } = logsDir();
		const now = Date.now();
		const live = file(
			logs,
			`detached-report-${process.pid}.json`,
			now - 3_600_000,
		);
		pruneDetachedFiles(root, now);
		expect(existsSync(live)).toBe(true);
	});

	// Each run's log is its own; the newest ended one stays, as the log of the
	// run before did.
	it("keeps the newest ended run's log and drops the older ones", async () => {
		const { root, logs } = logsDir();
		const now = Date.now();
		const [older, newer] = [await deadPid(), await deadPid()];
		const olderLog = file(logs, `detached-${older}.log`, now - 7_200_000);
		const newerLog = file(logs, `detached-${newer}.log`, now - 3_600_000);
		const live = file(logs, `detached-${process.pid}.log`, now - 9_000_000);
		pruneDetachedFiles(root, now);
		expect(existsSync(olderLog)).toBe(false);
		expect(existsSync(newerLog)).toBe(true);
		expect(existsSync(live)).toBe(true);
	});

	// A `dev --detach` killed between opening its log and spawning the run
	// left a file no pattern matched, so nothing ever removed it.
	it("drops the starting log a dead `dev --detach` left, and keeps a live one's", async () => {
		const { root, logs } = logsDir();
		const now = Date.now();
		const dead = file(
			logs,
			`detached-starting-${await deadPid()}.log`,
			now - 3_600_000,
		);
		const live = file(
			logs,
			`detached-starting-${process.pid}.log`,
			now - 3_600_000,
		);
		pruneDetachedFiles(root, now);
		expect(existsSync(dead)).toBe(false);
		expect(existsSync(live)).toBe(true);
	});

	// Only the next `dev --detach` pruned them: a checkout run attached
	// afterwards kept every detached log for good.
	it("is pruned by every run start, as run directories are", async () => {
		const { root, logs } = logsDir();
		const now = Date.now();
		const [older, newer] = [await deadPid(), await deadPid()];
		const olderLog = file(logs, `detached-${older}.log`, now - 7_200_000);
		const olderReport = file(
			logs,
			`detached-report-${older}.json`,
			now - 7_200_000,
		);
		const newerLog = file(logs, `detached-${newer}.log`, now - 3_600_000);
		new AppLogs(root, "attached-session", new Date(now));
		expect(existsSync(olderLog)).toBe(false);
		expect(existsSync(olderReport)).toBe(false);
		expect(existsSync(newerLog)).toBe(true);
	});
});
