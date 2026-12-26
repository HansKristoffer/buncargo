import { describe, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { useTempDirs } from "../test-env.testing";
import { AppLogs, listRunLogDirs, readLogLines } from "./app-logs";
import { MAX_LINE_CHARS } from "./line-splitter";
import {
	createErrorFilter,
	errorContextStart,
	lastErrorLines,
	lineLevel,
	printStream,
	RunOutput,
} from "./run-output";

const tempDir = useTempDirs();

const plain = (text: string) => Bun.stripANSI(text);

describe("RunOutput", () => {
	it("writes plain lines and run events to the app's log file", async () => {
		const root = tempDir("buncargo-run-output-");
		const logs = new AppLogs(root, "session-1234");
		const output = new RunOutput({ terminals: "pipe", logs });
		output.line("api", "\u001b[32mlistening\u001b[0m on 3000");
		output.line("api", "   ");
		output.state("api", { state: "failed", detail: "exit 1" });
		await output.close();
		const lines = readFileSync(logs.file("api"), "utf8").trim().split("\n");
		expect(lines.map((line) => line.slice(25))).toEqual([
			"listening on 3000",
			"[buncargo] failed (exit 1)",
		]);
		expect(listRunLogDirs(root)).toEqual([logs.dir]);
	});

	it("prints and logs an app's last words on close", async () => {
		const root = tempDir("buncargo-run-output-close-");
		const logs = new AppLogs(root, "session-close");
		const output = new RunOutput({ terminals: "pipe", logs });
		let printed = "";
		printStream(output, {
			width: 3,
			write: (text) => {
				printed += text;
			},
		});
		output.screen("api").write("a\r\nlast");
		await output.close();
		expect(plain(printed)).toContain("last");
		expect(readFileSync(logs.file("api"), "utf8")).toContain("last");
	});

	it("keeps only the last ten runs' logs, and every live run's", async () => {
		const root = tempDir("buncargo-run-logs-");
		const ended = Bun.spawn(["true"]);
		await ended.exited;
		const started = (index: number) =>
			new AppLogs(root, `s${index}`, new Date(Date.UTC(2026, 0, 1, 0, index)));
		// s0 is this live process's; the others' runs have ended.
		started(0);
		for (let index = 1; index < 12; index++)
			writeFileSync(join(started(index).dir, "owner.pid"), String(ended.pid));
		started(12);
		const dirs = listRunLogDirs(root);
		expect(dirs).toHaveLength(11);
		expect(dirs[0]).toEndWith("-s0");
		expect(dirs[1]).toEndWith("-s3");
	});

	it("orders runs started within the same second by start time", () => {
		const root = tempDir("buncargo-run-logs-ms-");
		const at = (ms: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, 0, ms));
		new AppLogs(root, "zzzz-older", at(100));
		const newer = new AppLogs(root, "aaaa-newer", at(900));
		expect(listRunLogDirs(root).at(-1)).toBe(newer.dir);
	});

	it("prints a stopped non-essential app with its errors and how to restart it", () => {
		const output = new RunOutput({ terminals: "pipe" });
		let printed = "";
		printStream(output, {
			width: 7,
			write: (text) => {
				printed += text;
			},
		});
		output.line("shopify", "compiling extension");
		output.line("shopify", "Error: extension build failed");
		output.state("shopify", {
			state: "failed",
			detail: "exit 1",
			restartable: true,
		});
		output.state("api", { state: "failed", detail: "exit 1" });
		const text = plain(printed);
		expect(text).toContain("➜  shopify  compiling extension");
		expect(text).toContain(
			"shopify failed (exit 1); the rest of the run keeps going",
		);
		expect(text).toContain("Error: extension build failed");
		expect(text).toContain("buncargo restart shopify");
		// An essential app's failure ends the run; the run reports that itself.
		expect(text).not.toContain("api failed");
	});

	it("reads levels and picks the error lines of a tail", () => {
		expect(lineLevel("✗ Build failed")).toBe("error");
		expect(lineLevel("Warning: deprecated")).toBe("warn");
		expect(lineLevel("GET / 200")).toBeUndefined();
		expect(lastErrorLines(["a", "Error: x", "b"])).toEqual(["Error: x"]);
		expect(lastErrorLines(["a", "b"])).toEqual(["a", "b"]);
	});

	// `logs --errors` listed a cron notice as an error because it said "Failed".
	it("takes the level a logger wrote over the words of the line", () => {
		expect(
			lineLevel(
				"[core] INFO: Failed to read crontab /etc/crontab, cron is disabled",
			),
		).toBeUndefined();
		expect(lineLevel("2026-11-03T10:00:00Z DEBUG retry failed, again")).toBe(
			undefined,
		);
		expect(lineLevel("[WARN] upload failed, retrying")).toBe("warn");
		expect(lineLevel('level=info msg="health check failed once"')).toBe(
			undefined,
		);
		expect(lineLevel('{"level":30,"msg":"request failed"}')).toBeUndefined();
		expect(lineLevel('{"level":50,"msg":"boom"}')).toBe("error");
		expect(lineLevel("[ERROR] job.completed {")).toBe("error");
		expect(lineLevel("Error: connect ECONNREFUSED")).toBe("error");
		expect(lineLevel("TypeError: x is not a function")).toBe("error");
		// Prose that starts with a level word is not a level.
		expect(lineLevel("info about the failed job")).toBe("error");
	});

	it("reads an HTTP 5xx response as an error, and no other 5xx number", () => {
		expect(lineLevel(" GET /api/orders 500 in 42ms")).toBe("error");
		expect(lineLevel(" POST /login 502 in 1.2s")).toBe("error");
		expect(lineLevel("HTTP/1.1 503 Service Unavailable")).toBe("error");
		expect(lineLevel(" GET /dashboard 200 in 500ms")).toBeUndefined();
		expect(lineLevel("listening on http://localhost:5000")).toBeUndefined();
	});

	it("recognizes complete, marked level words within the logger prefix", () => {
		expect(lineLevel("   info  42\t[api] (<Notice>): failed")).toBeUndefined();
		expect(lineLevel("one two three four INFO: failed")).toBe("error");
		expect(lineLevel("one two three four CRIT")).toBeUndefined();
		expect(lineLevel("[noticeboard] failed")).toBe("error");
		expect(lineLevel("LOGINFO: failed")).toBe("error");
		expect(lineLevel("<eRr>, retry")).toBe("error");
		expect(lineLevel("[WARN] level=info failed")).toBeUndefined();
		// Inherited object fields are not logger levels.
		expect(lineLevel("[constructor] failed")).toBe("error");
		expect(lineLevel("level=constructor failed")).toBe("error");
		expect(lineLevel("__proto__: ready")).toBeUndefined();
	});

	it("uses a live line's level, including no level, while tracking blocks and stacks", () => {
		const filter = createErrorFilter({ includeWarnings: true });
		const matches = (text: string, level?: "warn" | "error") =>
			filter({
				app: "api",
				raw: text,
				text,
				event: false,
				time: new Date(),
				level,
			});
		expect(matches("retrying {", "warn")).toBe(true);
		expect(matches("  attempt: 2")).toBe(true);
		expect(matches("}")).toBe(true);
		expect(matches("  at retry")).toBe(true);
		expect(matches("error count = 0")).toBe(false);
		expect(matches("  at retry")).toBe(false);
		expect(matches("timeout", "error")).toBe(true);
	});

	it("keeps the structured block an error line opens, and drops an INFO block's", () => {
		const lines = [
			"[INFO] job.started {",
			'  error_type: "none",',
			"}",
			"[ERROR] job.completed {",
			"  id: 7,",
			'  error_type: "Error",',
			"  details: { attempt: 2 },",
			"}",
			"GET / 200",
		];
		expect(lines.filter(createErrorFilter())).toEqual([
			"[ERROR] job.completed {",
			"  id: 7,",
			'  error_type: "Error",',
			"  details: { attempt: 2 },",
			"}",
		]);
	});

	it("skips closed blocks before a cutoff but replays an open nested error", () => {
		const logs = new AppLogs(tempDir("buncargo-log-context-"), "session");
		const old = new Date(0);
		const now = new Date(1);
		for (let i = 0; i < 500; i++) {
			for (const text of ["[INFO] ok {", '  detail: "error",', "}"]) {
				logs.write("api", text, old);
			}
		}
		for (const text of ["[ERROR] failed {", "  jobs: [", "  ]"]) {
			logs.write("api", text, old);
		}
		logs.write("api", "}", now);
		logs.write("api", "    at request", now);
		logs.flush();

		const read = readLogLines(logs.file("api"), undefined, {
			since: now.toISOString(),
			context: {
				start: errorContextStart,
				createFilter: createErrorFilter,
				follow: false,
			},
		});
		const lines = read.lines.map((line) => line.text);
		expect(lines).toHaveLength(5);
		expect(lines.filter(createErrorFilter())).toEqual(lines);
	});

	it("replays only the old stack needed for a later follow read", () => {
		const logs = new AppLogs(tempDir("buncargo-log-context-"), "session");
		const old = new Date(0);
		const since = new Date(1).toISOString();
		for (let i = 0; i < 500; i++) logs.write("api", "ok", old);
		logs.write("api", "Error: failed", old);
		for (let i = 0; i < 300; i++) logs.write("api", "    at request", old);
		logs.flush();

		const filter = createErrorFilter();
		const file = logs.file("api");
		const once = readLogLines(file, undefined, {
			since,
			context: {
				start: errorContextStart,
				createFilter: createErrorFilter,
				follow: false,
			},
		});
		expect(once.lines).toEqual([]);
		const first = readLogLines(file, undefined, {
			since,
			context: {
				start: errorContextStart,
				createFilter: createErrorFilter,
				follow: true,
			},
		});
		expect(once.cursor).toEqual(first.cursor);
		expect(first.lines).toHaveLength(301);
		expect(
			first.lines.filter((line) => filter(line.text) && line.time >= since),
		).toEqual([]);

		logs.write("api", "Caused by: timeout", new Date(2));
		logs.flush();
		const next = readLogLines(file, first.cursor);
		expect(next.lines.filter((line) => filter(line.text))).toEqual([
			{ time: new Date(2).toISOString(), text: "Caused by: timeout" },
		]);
	});

	it("finds the last matching rows in a large error log without losing follow state", () => {
		const logs = new AppLogs(tempDir("buncargo-log-context-"), "session");
		const time = new Date(0);
		for (let i = 0; i < 1_000; i++) {
			for (const text of [
				"[INFO] ok {",
				"  Error: data",
				"}",
				"Error: retry",
			]) {
				logs.write("api", text, time);
			}
		}
		logs.write("api", "[ERROR] failed {", time);
		logs.write("api", "  reason: timeout", time);
		logs.write("api", "}", time);
		logs.flush();

		const file = logs.file("api");
		const first = readLogLines(file, undefined, {
			tailLines: 2,
			context: {
				start: errorContextStart,
				createFilter: createErrorFilter,
				follow: true,
			},
		});
		expect(first.lines.length).toBeLessThan(3_000);
		const filter = createErrorFilter();
		const hits = first.lines.map((line) => line.text).filter(filter);
		expect(hits.slice(-2)).toEqual(["  reason: timeout", "}"]);
		expect(hits).not.toContain("  Error: data");

		logs.write("api", "    at request", time);
		logs.flush();
		const next = readLogLines(file, first.cursor);
		expect(next.lines.map((line) => line.text).filter(filter)).toEqual([
			"    at request",
		]);
	});
});

describe("RunOutput.pipe", () => {
	// A pipe hands over bytes wherever the kernel cut them: `é` split across
	// two chunks became two U+FFFD in the line and in what captures read.
	it("keeps a character cut across chunks whole, in the line and the raw text", () => {
		const output = new RunOutput({ terminals: "pipe" });
		const stream = new PassThrough();
		const texts: string[] = [];
		output.pipe("api", stream, (text) => texts.push(text));
		const bytes = Buffer.from("café ready\n");
		const cut = bytes.indexOf(0xa9);
		stream.write(bytes.subarray(0, cut));
		stream.write(bytes.subarray(cut));
		expect(output.tail("api")).toEqual(["café ready"]);
		expect(texts.join("")).toBe("café ready\n");
	});

	it("caps a complete oversized line without splitting an emoji across log entries", () => {
		const output = new RunOutput({ terminals: "pipe" });
		const stream = new PassThrough();
		output.pipe("api", stream);
		const prefix = "x".repeat(MAX_LINE_CHARS - 1);
		stream.write(`${prefix}🌱ready\nnext\n`);
		const lines = output.tail("api");
		expect(lines.map((line) => line.length)).toEqual([prefix.length, 7, 4]);
		expect(lines[1]).toBe("🌱ready");
	});

	it("ends a line that never ends at the cap, keeping the rest for the next", () => {
		const output = new RunOutput({ terminals: "pipe" });
		const stream = new PassThrough();
		output.pipe("api", stream);
		stream.write("x".repeat(MAX_LINE_CHARS + 5));
		stream.end("y\n");
		const tail = output.tail("api");
		expect(tail.map((line) => line.length)).toEqual([MAX_LINE_CHARS, 6]);
	});
});
