import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { HEADLESS_SCREEN_SCROLLBACK } from "../../core/process/app-screen";
import { RunOutput, type StartReply } from "../../core/process/run-output";
import {
	fakeBinary,
	until,
	useEnv,
	useTempDirs,
} from "../../core/test-env.testing";
import { RunTui } from "./run-tui";

const tempDir = useTempDirs();
// Pager tests point $PAGER at a fake: each test gets the original back.
useEnv(() => ({ PAGER: process.env.PAGER }));

const CHILD = join(import.meta.dir, "tui-child.testing.ts");

/** `command` under a real pseudo-terminal, with what it printed so far. */
function inTerminal(command: string[]) {
	let printed = "";
	const proc = Bun.spawn(command, {
		terminal: {
			cols: 80,
			rows: 20,
			data: (_terminal, data) => {
				printed += new TextDecoder().decode(data);
			},
		},
	});
	return {
		proc,
		output: () => printed,
		/** SIGTERM the child by its own pid, never by a pattern other worktrees' runs share. */
		terminate: () => {
			const pid = Number(/pid:(\d+)/.exec(printed)?.[1]);
			if (pid) process.kill(pid, "SIGTERM");
		},
	};
}

describe("RunTui terminal restore", () => {
	// A crash must never leave the user's terminal broken: `stty` reads the
	// same terminal once the child is gone.
	for (const [how, message] of [
		["throw", "error: boom"],
		["reject", "error: rejected"],
		["exit"],
		["sigterm"],
	] as const) {
		it(`restores the terminal when the process ends by ${how}`, async () => {
			const child = `${JSON.stringify(process.execPath)} ${JSON.stringify(CHILD)} ${how}`;
			const run = inTerminal(["sh", "-c", `${child}; echo "exit:$?"; stty -a`]);
			if (how === "sigterm") {
				await until(() => run.output().includes("hello from api"));
				run.terminate();
			}
			await run.proc.exited;

			const output = run.output();
			expect(output).toContain("\u001b[?1049h");
			const after = output.slice(output.lastIndexOf("\u001b[?1049h"));
			expect(after).toContain("\u001b[?1049l");
			expect(after.lastIndexOf("\u001b[?25h")).toBeGreaterThan(
				after.lastIndexOf("\u001b[?25l"),
			);
			// Canonical mode and echo are back on: not raw any more.
			expect(output).toMatch(/[^-]icanon/);
			expect(output).toMatch(/[^-]echo\b/);

			// The error is printed after the screen is left, not erased with it.
			if (!message) return;
			const left = Bun.stripANSI(
				output.slice(output.lastIndexOf("\u001b[?1049l")),
			);
			expect(left).toContain(message);
			expect(left).toContain("exit:1");
		});
	}
});

/** A terminal that records what was written and whether raw mode is on. */
function fakeTerminal(columns: number, rows: number) {
	const writes: string[] = [];
	const stdin = Object.assign(new PassThrough(), {
		raw: false,
		setRawMode(on: boolean) {
			stdin.raw = on;
			return stdin;
		},
	});
	const stdout = Object.assign(new PassThrough(), {
		columns,
		rows,
		write(chunk: string | Uint8Array) {
			writes.push(String(chunk));
			return true;
		},
	});
	return {
		stdin: stdin as unknown as NodeJS.ReadStream & { raw: boolean },
		stdout: stdout as unknown as NodeJS.WriteStream,
		writes,
	};
}

/** What the tests read of a TUI, and `input`: stdin without the stream's delay. */
interface Internals {
	input(data: string): void;
	mode: { kind: string };
	frame: string[];
	lines: unknown[];
	unread: Set<string>;
	pager?: unknown;
	timer?: unknown;
}

const opened: { tui: RunTui; output: RunOutput }[] = [];
afterEach(() => {
	for (const { tui, output } of opened.splice(0)) {
		tui.stop();
		output.dispose();
	}
});

/** A started TUI on a fake terminal, stopped after the test; `copied` collects its copies. */
function openTui({
	columns = 80,
	rows = 20,
	tailLines,
	...overrides
}: Partial<ConstructorParameters<typeof RunTui>[0]> & {
	columns?: number;
	rows?: number;
	tailLines?: number;
} = {}) {
	const terminal = fakeTerminal(columns, rows);
	const output = new RunOutput({ terminals: "pipe", tailLines });
	const copied: string[] = [];
	const tui = new RunTui({
		output,
		apps: ["api"],
		taskNames: new Set(),
		leftOut: new Set(),
		info: () => [],
		actions: [],
		logPath: () => undefined,
		urlFor: () => undefined,
		quit: () => {},
		stdin: terminal.stdin,
		stdout: terminal.stdout,
		copy: (text) => {
			copied.push(text);
			return "clipboard";
		},
		...overrides,
	});
	opened.push({ tui, output });
	tui.start();

	const internals = tui as unknown as Internals;
	const type = (data: string) => internals.input(data);
	/** What was drawn since write `since`, without escapes, once it shows `text`. */
	const frame = async (text: string, since = 0) => {
		const drawn = () => Bun.stripANSI(terminal.writes.slice(since).join(""));
		await until(() => drawn().includes(text));
		return drawn();
	};
	return {
		tui,
		terminal,
		output,
		copied,
		internals,
		type,
		frame,
		/** Type `keys`, and what is drawn from then on once it shows `text`. */
		typeUntil: (keys: string, text: string) => {
			const since = terminal.writes.length;
			type(keys);
			return frame(text, since);
		},
		/** Row `index` of the last frame, without escapes. */
		row: (index: number) => Bun.stripANSI(internals.frame[index] ?? ""),
		/** Print `text` on the api's own terminal, resolved once parsed. */
		write: (text: string) =>
			new Promise<void>((resolve) =>
				output.screen("api").term.write(text, resolve),
			),
	};
}

const wheelUp = "\u001b[<64;40;10M";
const press = (col: number, row: number) => `\u001b[<0;${col};${row}M`;
const drag = (col: number, row: number) => `\u001b[<32;${col};${row}M`;
const release = (col: number, row: number) => `\u001b[<0;${col};${row}m`;
/** Rows 1 header, 2 its rule, 3 Overview, 4 the rule, 5 api. */
const selectApi = press(3, 5) + release(3, 5);

describe("RunTui", () => {
	it("completes write callbacks of output it captures", async () => {
		const { output } = openTui();
		await new Promise<void>((resolve) =>
			process.stdout.write("from a hook\n", () => resolve()),
		);
		await new Promise<void>((resolve) =>
			process.stderr.write("warned\n", "utf8", () => resolve()),
		);
		expect(output.tail("buncargo")).toEqual(["from a hook", "warned"]);
	});

	it("gives back the process's own writes and the default app size once stopped", () => {
		const ownWrite = process.stdout.write;
		const { tui, output } = openTui();
		expect(process.stdout.write).not.toBe(ownWrite);
		expect(output.screenSize()).toEqual(tui.paneSize());
		tui.stop();
		expect(process.stdout.write).toBe(ownWrite);
		expect(output.screenSize()).toEqual({ cols: 80, rows: 24 });
	});
});

describe("RunTui pager", () => {
	// The pager has the terminal in cooked mode, so Ctrl-C is a real SIGINT to
	// the whole process group, the run included. Like less, the fake pager
	// ignores it: only the TUI closing it ends it.
	it("closes the pager on Ctrl-C and keeps the run", async () => {
		const pager = fakeBinary(
			tempDir("buncargo-tui-pager-int-"),
			"pager.sh",
			"trap '' INT\necho pager-open\nexec sleep 30\n",
		);
		const { proc, output, terminate } = inTerminal([
			process.execPath,
			CHILD,
			"pager",
			pager,
		]);
		try {
			await until(() => output().includes("hello from api"));
			proc.terminal?.write("j");
			proc.terminal?.write("l");
			await until(() => output().includes("pager-open"));
			proc.terminal?.write("\u0003");
			// The TUI takes the screen back once the pager is gone.
			const reentered = () =>
				output()
					.slice(output().indexOf("pager-open"))
					.includes("\u001b[?1049h");
			await until(() => reentered() || output().includes("run interrupted"));
			expect(output()).not.toContain("run interrupted");
		} finally {
			terminate();
			await proc.exited;
		}
		expect(proc.exitCode).toBe(143);
	});

	it("leaves the terminal restored when the run ends while the pager is open", async () => {
		const dir = tempDir("buncargo-tui-pager-");
		process.env.PAGER = fakeBinary(dir, "pager.sh", "exec sleep 5\n");
		const { tui, terminal, internals, type } = openTui({
			logPath: () => join(dir, "api.log"),
		});
		type("j");
		type("l");
		// Suspended: the pager has the keys and the plain screen.
		expect(terminal.stdin.raw).toBe(false);
		expect(terminal.stdin.listenerCount("data")).toBe(0);
		tui.stop();
		// Past the pager's exit, when the TUI decides whether to take the screen back.
		await until(() => internals.pager === undefined);
		const last = terminal.writes.join("");
		expect(last.lastIndexOf("\u001b[?1049l")).toBeGreaterThan(
			last.lastIndexOf("\u001b[?1049h"),
		);
		expect(terminal.stdin.raw).toBe(false);
	});

	it("opens a chronologically merged log file in $PAGER when `l` is pressed in Overview", async () => {
		const dir = tempDir("buncargo-tui-merged-log-");
		const captured = join(dir, "captured.txt");
		process.env.PAGER = fakeBinary(
			dir,
			"pager.sh",
			`cp "$1" ${JSON.stringify(captured)}\n`,
		);
		writeFileSync(
			join(dir, "api.log"),
			"2026-11-27T10:00:01.000Z api first\n2026-11-27T10:00:03.000Z api third\n",
		);
		writeFileSync(
			join(dir, "web.log"),
			"2026-11-27T10:00:02.000Z web second\n",
		);
		const { type } = openTui({ apps: ["api", "web"], logPath: () => dir });
		type("l");
		const merged = () =>
			existsSync(captured) ? readFileSync(captured, "utf8") : "";
		await until(() => merged() !== "");
		const rows = merged().trim().split("\n");
		expect(rows[0]).toMatch(/ api +api first$/);
		expect(rows[1]).toMatch(/ web +web second$/);
		expect(rows[2]).toContain("api third");
	});
});

describe("RunTui mouse", () => {
	it("scrolls the Overview with the wheel, and End follows the output again", async () => {
		const { tui, terminal, output, type, frame, typeUntil } = openTui();
		for (let i = 0; i < 60; i++) output.line("api", `line ${i}`);
		expect(terminal.writes.join("")).toContain("\u001b[?1000h");
		type(wheelUp + wheelUp);
		await frame("↑ 6 lines · End to follow");
		expect(await typeUntil("\u001b[F", "line 59")).not.toContain("↑ 6 lines");

		// Reporting is turned off again with the screen.
		tui.stop();
		const last = terminal.writes.join("");
		expect(last.lastIndexOf("\u001b[?1000l")).toBeGreaterThan(
			last.lastIndexOf("\u001b[?1000h"),
		);
	});

	it("selects an app clicked in the sidebar", async () => {
		const { typeUntil } = openTui({
			apps: ["api", "web"],
			urlFor: (app) => `http://${app}.test`,
		});
		await typeUntil(press(3, 6) + release(3, 6), "http://web.test");
	});
});

describe("RunTui pipe panes", () => {
	it("keeps a scrolled-back pane on the oldest kept line once the tail is full", async () => {
		const { output, type, frame } = openTui({ tailLines: 40 });
		for (let i = 0; i < 40; i++) output.line("api", `old ${i}`);
		type("j");
		type("\u0015");
		for (let i = 0; i < 60; i++) output.line("api", `new ${i}`);
		// The tail now starts at `new 20`: the pane shows it, not nothing.
		await frame("new 20");
	});
});

describe("RunTui interact mode", () => {
	const setup = () => {
		const forwarded: string[] = [];
		let quits = 0;
		const { output, internals, type } = openTui({ quit: () => quits++ });
		output.screen("api").input = (data: string) => void forwarded.push(data);
		type("j");
		type("\r");
		expect(internals.mode.kind).toBe("interact");
		return {
			internals,
			type,
			forwarded,
			quits: () => quits,
			// Past the wait that tells a lone Esc from the start of a longer key.
			left: () => until(() => internals.mode.kind !== "interact"),
		};
	};

	it("leaves on a lone Esc or Ctrl-], and still sends escape sequences to the app", async () => {
		const { internals, type, forwarded, left } = setup();
		type("\u001b[A");
		type("\u001bb");
		type("\u001b");
		expect(internals.mode.kind).toBe("interact");
		await left();
		expect(forwarded).toEqual(["\u001b[A", "\u001bb"]);

		type("\r");
		type("x\u001d");
		expect(internals.mode.kind).toBe("navigate");
		expect(forwarded).toEqual(["\u001b[A", "\u001bb", "x"]);
	});

	it("reads keys across chunk boundaries", async () => {
		const { internals, type, forwarded, quits, left } = setup();
		// Alt+q split in two: one key for the app, not Esc then q (quit).
		type("\u001b");
		type("q");
		// A mouse report split in two: the wheel, never typed into the app.
		type("\u001b[<64;");
		type("40;10M");
		expect(internals.mode.kind).toBe("interact");
		expect(quits()).toBe(0);
		expect(forwarded).toEqual(["\u001bq"]);

		// A key and Esc in one chunk: the key goes to the app, Esc leaves.
		type("a\u001b");
		await left();
		expect(forwarded).toEqual(["\u001bq", "a"]);
	});

	it("never types mouse reports into an app", () => {
		const { type, forwarded } = setup();
		type(`a${wheelUp}b`);
		type(wheelUp);
		expect(forwarded).toEqual(["ab"]);
	});
});

describe("RunTui selection", () => {
	it("copies a drag in the Overview as whole lines, and highlights it", async () => {
		const { copied, terminal, output, type, typeUntil } = openTui();
		output.line("api", "first line");
		output.line("api", `second ${"x".repeat(200)} end`);
		// 80x20 terminal: sidebar 1-18, divider 19, the pane from column 20 and rows 3..19; the two
		// lines sit on the last two pane rows.
		await typeUntil(
			press(20, 18) + drag(80, 19) + release(80, 19),
			"Copied 2 lines",
		);
		expect(copied).toHaveLength(1);
		const [first, second] = copied[0].split("\n");
		expect(first).toMatch(/^\d\d:\d\d:\d\d api {7}first line$/);
		// Dragged to the edge: the cut-off line is copied in full.
		expect(second).toEndWith(`${"x".repeat(200)} end`);
		expect(terminal.writes.join("")).toContain("\u001b[7m");

		// Stopping mid-line copies only up to there.
		type(press(20, 19) + drag(39, 19) + release(39, 19));
		expect(copied[1]).toMatch(/^\d\d:\d\d:\d\d api {7}s$/);
	});

	it("copies from an app's own terminal", async () => {
		const { copied, type, write } = openTui();
		await write("alpha beta\r\ngamma delta\r\n");
		type(selectApi);
		type(press(26, 3) + drag(24, 4) + release(24, 4));
		expect(copied).toEqual(["beta\ngamma"]);
	});

	// The panes of `dev` connected to a background run: log lines, no terminal.
	it("copies a drag in the pane of an app without a terminal, and highlights it", async () => {
		const { copied, terminal, output, type, typeUntil } = openTui();
		output.line("api", "alpha beta");
		output.line("api", `gamma ${"x".repeat(200)} end`);
		type(selectApi);
		// The two lines sit on the last two pane rows.
		await typeUntil(
			press(26, 18) + drag(24, 19) + release(24, 19),
			"Copied 2 lines",
		);
		expect(copied).toEqual(["beta\ngamma"]);
		expect(terminal.writes.join("")).toContain("\u001b[7mbeta");

		// From the empty rows above, to the edge: every line in full.
		type(press(20, 5) + drag(80, 19) + release(80, 19));
		expect(copied[1]).toBe(`alpha beta\ngamma ${"x".repeat(200)} end`);
	});

	it("copies the lines shown in a scrolled-back pane without a terminal", () => {
		const { copied, output, type } = openTui();
		for (let i = 0; i < 40; i++) output.line("api", `line-${i}`);
		type(selectApi);
		type("g"); // the oldest line kept
		type(press(20, 3) + drag(80, 4) + release(80, 4));
		expect(copied).toEqual(["line-0\nline-1"]);
	});

	it("keeps a selection on its lines while an app without a terminal prints", () => {
		const { copied, output, type } = openTui({ tailLines: 20 });
		// Identical lines around it: only the position tells them apart.
		for (let i = 0; i < 19; i++) output.line("api", "same");
		output.line("api", "target");
		type(selectApi);
		type(press(20, 18) + drag(80, 19));
		for (let i = 0; i < 5; i++) output.line("api", "same");
		type(release(80, 19));
		expect(copied).toEqual(["same\ntarget"]);

		// Its lines dropped or cleared under a drag: nothing is copied.
		type(press(20, 18) + drag(80, 19));
		for (let i = 0; i < 20; i++) output.line("api", "newer");
		type(release(80, 19));
		type(press(20, 18) + drag(80, 19));
		output.clearTail("api");
		for (let i = 0; i < 20; i++) output.line("api", "after");
		type(release(80, 19));
		expect(copied).toHaveLength(1);
	});

	it("copies lines the app wrapped itself as one line each", async () => {
		const { copied, type, typeUntil, write } = openTui();
		// Wrapped the way Ink wraps at the 61-column pane, one column of
		// padding on each side.
		const rows = [
			" Your app is running. Press p to open the preview in the",
			" browser.",
			" Preview URL: https://admin.shopify.com/store/s/apps/bb99c65",
			" 43038?dev-console=show",
			" GraphiQL URL: http://localhost:3457/graphiql",
		];
		await write(`${rows.join("\r\n")}\r\n`);
		type(selectApi);
		await typeUntil(
			press(20, 3) + drag(80, 7) + release(80, 7),
			"Copied 3 lines",
		);
		expect(copied).toEqual([
			[
				" Your app is running. Press p to open the preview in the browser.",
				" Preview URL: https://admin.shopify.com/store/s/apps/bb99c6543038?dev-console=show",
				" GraphiQL URL: http://localhost:3457/graphiql",
			].join("\n"),
		]);
	});

	it("keeps the lines of an app the terminal had to wrap", async () => {
		const { copied, type, write } = openTui();
		// Wider than the 61-column pane, so the terminal wraps it, and its
		// last row ends close enough to the edge to look wrapped by the app.
		const long = `request ${"x".repeat(50)} ${"y".repeat(57)}`;
		await write(`${long}\r\ndone\r\n`);
		type(selectApi);
		type(press(20, 3) + drag(80, 5) + release(80, 5));
		expect(copied).toEqual([`${long}\ndone`]);
	});

	it("ends a selection where the button is released", async () => {
		const { copied, terminal, output, type } = openTui();
		output.line("api", "only line");
		// No motion report between press and release.
		type(press(20, 19) + release(39, 19));
		expect(copied[0]).toMatch(/^\d\d:\d\d:\d\d api {7}o$/);
		// The highlight is in the pane, not the sidebar's selected row.
		await until(() =>
			terminal.writes
				.join("")
				// biome-ignore lint/suspicious/noControlCharactersInRegex: cursor moves
				.split(/\u001b\[\d+;1H/)
				.map((row) => row.split("│").slice(1).join("│"))
				.some((row) => row.includes("\u001b[7m")),
		);
	});

	it("copies the lines it selected after the Overview drops old ones", () => {
		const { copied, output, type } = openTui();
		for (let i = 0; i < 10_000; i++) output.line("api", `line-${i}`);
		// The last line, from the start of its text to its end.
		type(press(39, 19) + drag(80, 19));
		output.line("api", "line-new");
		type(release(80, 19));
		expect(copied).toEqual(["line-9999"]);
	});

	it("copies the rows it selected after the app's scrollback trims", async () => {
		const { copied, output, type, write } = openTui();
		await write(lines(0, 10_100));
		type(selectApi);
		// The top pane row, whole.
		type(press(20, 3) + drag(80, 3));
		const buffer = output.screen("api").term.buffer.active;
		const selected = buffer.getLine(buffer.baseY)?.translateToString(true);
		await write("more\r\n");
		type(release(80, 3));
		expect(copied).toEqual([selected ?? ""]);

		// The app switching screens under a drag ends it: nothing is copied.
		type(press(20, 3) + drag(80, 4));
		await write("\u001b[?1049h");
		type(release(80, 4));
		expect(copied).toHaveLength(1);
	});

	it("treats a click without a drag as no selection", () => {
		const { copied, output, type } = openTui();
		output.line("api", "only line");
		type(press(30, 19) + release(30, 19));
		expect(copied).toEqual([]);
	});

	it("ends a selection begun in interact mode when a key is typed", async () => {
		const { copied, output, type, write } = openTui();
		await write("alpha beta\r\ngamma delta\r\n");
		output.screen("api").input = () => {};
		type("j\r");
		type(press(26, 3) + drag(24, 4));
		type("x");
		type(release(24, 4));
		expect(copied).toEqual([]);
	});

	it("copies the exact text selected on a wrapped Overview continuation row", async () => {
		const { copied, output, internals, type, frame, typeUntil } = openTui();
		output.line("api", `${"x".repeat(45)}TARGET_TOKEN`);
		await typeUntil("w", "Line wrap on");
		await frame("TARGET_TOKEN");

		const rows = internals.frame.map((row) => Bun.stripANSI(row));
		const index = rows.findIndex((row) => row.includes("TARGET_TOKEN"));
		expect(index).toBeGreaterThanOrEqual(3);
		const from = rows[index].indexOf("TARGET_TOKEN") + 1;
		const to = from + "TARGET_TOKEN".length - 1;
		const y = index + 1;
		type(press(from, y) + drag(to, y) + release(to, y));
		expect(copied).toEqual(["TARGET_TOKEN"]);
	});
});

const lines = (from: number, count: number) =>
	Array.from({ length: count }, (_, i) => `row-${from + i}\r\n`).join("");

describe("RunTui state", () => {
	// `r` before the spawner has bound its controls restarts nothing.
	it("says an app cannot restart yet rather than that it is restarting", async () => {
		const { type, typeUntil } = openTui();
		type("j");
		expect(await typeUntil("r", "cannot restart")).not.toContain(
			"Restarting api",
		);
	});

	it("shows the interact footer again once a key is typed after a copy", async () => {
		const { output, type, typeUntil, write } = openTui();
		await write("alpha beta\r\ngamma delta\r\n");
		output.screen("api").input = () => {};
		type("j\r");
		await typeUntil(press(26, 3) + drag(24, 4) + release(24, 4), "Copied");
		await typeUntil("x", "interacting with api");
	});

	it("goes back to the live bottom when keys are typed into an app scrolled back", async () => {
		const { output, type, typeUntil, write } = openTui();
		const typed: string[] = [];
		output.screen("api").input = (data: string) => void typed.push(data);
		await write(lines(0, 100));
		type("j");
		await typeUntil(wheelUp, "↑ 3 lines");
		type("\r");
		expect(await typeUntil("x", "keys go to the app")).not.toContain("↑");
		expect(typed).toEqual(["x"]);
	});

	// On a remote server the browser is on the terminal's machine, not this one.
	it("copies the URL `o` cannot open, and links it in the header", async () => {
		const copied: string[] = [];
		const { internals, type, typeUntil } = openTui({
			urlFor: () => "http://api.test:5173",
			copy: (text) => {
				copied.push(text);
				return "terminal";
			},
			open: () => false,
		});
		type("j");
		await typeUntil(
			"o",
			"No browser on this machine; copied http://api.test:5173 (through the terminal)",
		);
		expect(copied).toEqual(["http://api.test:5173"]);
		expect(internals.frame[0]).toContain(
			"\u001b]8;;http://api.test:5173\u001b\\",
		);
	});

	// The Overview already kept its place; an app's pane slid with each line.
	it("keeps a scrolled-back app pane on the same text as the app prints", async () => {
		const { terminal, type, typeUntil, frame, row, write } = openTui();
		const topRow = () => /row-\d+/.exec(row(2))?.[0];
		await write(lines(0, 100));
		type("j");
		await typeUntil(wheelUp, "↑ 3 lines");
		const top = topRow();
		expect(top).toBeDefined();
		const since = terminal.writes.length;
		await write(lines(100, 5));
		await frame("↑ 8 lines", since);
		expect(topRow()).toBe(top);
	});

	it("marks only apps unread, never buncargo's own lines", () => {
		const { output, internals } = openTui();
		output.line("buncargo", "error: something buncargo said");
		output.line("api", "error: the api failed");
		expect([...internals.unread]).toEqual(["api"]);
	});

	it("renders reactive task panes with `r run`, disables interact mode, and triggers on `r`", async () => {
		const triggered: string[] = [];
		const { output, internals, type, typeUntil } = openTui({
			apps: ["api", "gen:client"],
			taskNames: new Set(["gen:client"]),
		});
		output.controls = {
			restart: async (name) => {
				triggered.push(name);
				return true;
			},
			stop: async () => false,
		};
		output.state("gen:client", {
			state: "stopped",
			detail: "idle",
			restartable: true,
			rerunCommand: "buncargo run gen:client",
		});
		// Move from Overview -> api -> gen:client.
		const view = await typeUntil("jj", "r run");
		expect(view).toContain("idle");
		expect(view).not.toContain("enter interact");

		// Enter does not open interact mode on a task pane.
		type("\r");
		expect(internals.mode.kind).toBe("navigate");

		await typeUntil("r", "Running gen:client…");
		expect(triggered).toEqual(["gen:client"]);
	});

	it("lists an app the run left out as not started, and starts it on `r` or `s`", async () => {
		const started: string[] = [];
		const answers: StartReply[] = [
			{
				status: "refused",
				reason:
					"mobile needs redis, which this run did not start.\nThe rest of it.",
			},
			{ status: "started", apps: ["metro", "mobile"] },
		];
		const { terminal, output, typeUntil, frame } = openTui({
			apps: ["api", "mobile"],
			leftOut: new Set(["mobile"]),
			urlFor: (app) => `https://${app}.shop.localhost`,
		});
		output.state("api", { state: "ready" });
		const view = await typeUntil("jj", "r start");
		expect(view).toContain("off");
		expect(view).toContain("mobile is not part of this run yet");
		expect(view).not.toContain("https://mobile.shop.localhost");
		expect(view).not.toContain("enter interact");

		// Before the run binds the start: says so, and starts it once bound.
		await typeUntil("r", "mobile starts once the run's startup is done…");
		expect(started).toEqual([]);

		const since = terminal.writes.length;
		output.startApp = async (name) => {
			started.push(name);
			return answers.shift() ?? { status: "started", apps: [name] };
		};
		await frame("mobile needs redis, which this run did not start.", since);

		// Pressing `s` on a left-out `off` app starts it just like `r`.
		await typeUntil("s", "Starting metro, mobile…");
		expect(started).toEqual(["mobile", "mobile"]);

		// Started: an app like any other, restarted by `r`. Any key (a
		// redraw here) ends the message the footer shows meanwhile.
		output.state("mobile", { state: "starting" });
		await typeUntil("\u000c", "r restart");
	});

	it("keeps running when the URL list it shows becomes empty", async () => {
		let url: string | undefined = "https://shop.trycloudflare.com";
		const { type, typeUntil } = openTui({ urlFor: () => url });
		await typeUntil("o", "shop.trycloudflare.com");
		url = undefined;
		expect(() => type("j")).not.toThrow();
	});

	it("preserves multi-line structured error blocks and stack frames under `e` errors-only", async () => {
		const { output, typeUntil } = openTui();
		for (const line of [
			"[INFO] request.start {",
			'  error_type: "none",',
			"}",
			"[ERROR] job.failed {",
			"  id: 42,",
			"}",
			"Error: boom",
			"    at handleRequest (src/server.ts:12:5)",
			"GET /health 200",
		]) {
			output.line("api", line);
		}
		const view = await typeUntil("e", "errors and warnings only");
		expect(view).toContain("id: 42");
		expect(view).toContain("at handleRequest");
		expect(view).not.toContain("GET /health 200");
		expect(view).not.toContain('error_type: "none"');
	});

	// The overlay kept a scroll past its new end, so the first keys and wheel
	// notches up only used that up and moved nothing.
	it("scrolls the info overlay from what it shows once the window has grown", async () => {
		const { terminal, type, row } = openTui({ rows: 8 });
		type("iG");
		await until(() => row(2).includes("Open log in $PAGER"));

		terminal.stdout.rows = 14;
		terminal.stdout.emit("resize");
		await until(() => row(2).includes("toggle errors"));
		type(wheelUp);
		await until(() => row(2).includes("0..9"));
	});

	it("toggles stop/start with `s` and reports reused or failed restart/stop outcomes", async () => {
		const { output, type, typeUntil } = openTui({ apps: ["api", "reused"] });
		const events: string[] = [];
		output.state("api", { state: "ready" });
		output.state("reused", { state: "ready" });
		output.controls = {
			restart: async (name) => {
				events.push(`restart:${name}`);
				if (name === "reused") return false;
				output.state(name, { state: "ready" });
				return true;
			},
			stop: async (name) => {
				events.push(`stop:${name}`);
				if (name === "reused") return false;
				output.state(name, { state: "stopped", detail: "stopped" });
				return true;
			},
		};
		type("1"); // jump to api
		await typeUntil("s", "Stopped api");
		expect(events).toEqual(["stop:api"]);

		// Pressing `s` while stopped starts it back up.
		await typeUntil("s", "Starting api…");
		expect(events).toEqual(["stop:api", "restart:api"]);

		// Reused app reports honest refusal on `r` and `s`.
		type("2"); // jump to reused
		await typeUntil("r", "reused from another terminal");
		await typeUntil("s", "reused from another terminal");
	});

	it("supports clear (`c`), copy URL (`y`), wrap (`w`), sidebar toggle (`b`), info (`i`), and gives declared actions priority over `g`", async () => {
		const openedUrls: string[] = [];
		const { tui, terminal, output, copied, internals, type, frame, typeUntil } =
			openTui({
				apps: ["api", "web"],
				profile: "local",
				info: () => [" Custom Env Line: postgres:5432"],
				urlFor: (app) => `https://${app}.myapp.localhost`,
				actions: [
					{ app: "api", key: "g", label: "GraphiQL", open: "graphiql" },
				],
				open: (url) => {
					openedUrls.push(url);
					return true;
				},
			});
		output.line("api", "hello before clear");
		output.capture("api", {
			name: "graphiql",
			value: "https://graphiql.example.test",
			as: "value",
		});

		// Profile badge and DEC 2026 sync markers appear in rendered frames.
		expect(await frame("hello before clear")).toContain("local");
		expect(terminal.writes.join("")).toContain("\u001b[?2026h");

		await typeUntil("w", "Line wrap on");
		await typeUntil("c", "Cleared Overview");
		expect(internals.lines).toHaveLength(0);

		// `b` collapses sidebar and widens paneSize().
		const widthWithSidebar = tui.paneSize().cols;
		type("b");
		expect(tui.paneSize().cols).toBeGreaterThan(widthWithSidebar);
		type("[");
		expect(tui.paneSize().cols).toBe(widthWithSidebar);

		// `i` opens info overlay with env summary + keybindings, and `i` closes it.
		expect(await typeUntil("i", "Custom Env Line: postgres:5432")).toContain(
			"Keybindings",
		);
		type("i");

		// `2` jumps straight to `web` and `y` copies its URL.
		type("2");
		await typeUntil("y", "Copied web URL");
		expect(copied).toEqual(["https://web.myapp.localhost"]);

		// Declared action `g` wins over scroll-to-top `g`.
		await typeUntil("g", "Opened https://graphiql.example.test");
		expect(openedUrls).toEqual(["https://graphiql.example.test"]);
	});

	it("skips redrawing an active app pane when an unrelated background app prints", async () => {
		const { output, internals, typeUntil, write } = openTui({
			apps: ["api", "worker"],
		});
		await write("api ready\r\n");
		await typeUntil("1", "api ready"); // view api
		expect(internals.timer).toBeUndefined();

		// Ordinary background output does not schedule a redraw while viewing `api`.
		output.line("worker", "background info line 1");
		output.line("worker", "background info line 2");
		expect(internals.timer).toBeUndefined();

		// A new error in the background flips its unread `!` badge and triggers a redraw.
		output.line("worker", "Error: background boom");
		expect(internals.timer).toBeDefined();
	});

	it("keeps exact frame dimensions on narrow/short terminals and caches info overlay reads", async () => {
		let infoCalls = 0;
		const { output, internals, frame, typeUntil, row } = openTui({
			columns: 32,
			rows: 4,
			apps: ["api", "web"],
			info: () => {
				infoCalls++;
				return [" Env summary line"];
			},
		});
		output.line("web", "narrow boot");
		await frame("narrow boot");
		expect(internals.frame.map((drawn) => Bun.stringWidth(drawn))).toEqual([
			32, 32, 32, 32,
		]);
		// Footer is preserved at row 3 even when terminal height is 4.
		expect(row(3)).toContain("select");

		// Info overlay caches `info()` instead of calling it on every log line.
		await typeUntil("i", "Env summary line");
		const callsAfterOpen = infoCalls;
		output.line("web", "chatter 1");
		output.line("web", "chatter 2");
		expect(infoCalls).toBe(callsAfterOpen);
	});

	it("renders a sidebar notice box, triggers its action on key or click, and updates on refresh", async () => {
		let connected = true;
		let actionCount = 0;
		const { tui, terminal, output, internals, type, frame, typeUntil } =
			openTui({
				urlFor: () => "https://api.myapp.localhost",
				notice: {
					box: () =>
						connected
							? {
									tone: "connected",
									title: "Connected",
									lines: ["Already running", "other term · pid 99"],
									action: { key: "t", label: "Restart here" },
								}
							: {
									tone: "disconnected",
									title: "Disconnected",
									lines: ["Instance ended"],
									action: { key: "t", label: "Start here" },
								},
					onAction: () => {
						actionCount++;
					},
				},
			});
		output.state("api", { state: "ready" }, { quiet: true });
		const initial = await frame("[t] Restart here");
		expect(initial).toContain("Connected");
		expect(initial).toContain("Already running");
		expect(initial).toContain("t restart here");

		// Pressing `t` triggers the notice action.
		type("t");
		expect(actionCount).toBe(1);

		// Clicking the `[t] Restart here` row in the sidebar also triggers it.
		const actionTermRow =
			internals.frame.findIndex((drawn) =>
				Bun.stripANSI(drawn).includes("[t] Restart here"),
			) + 1;
		expect(actionTermRow).toBeGreaterThan(2);
		type(press(5, actionTermRow));
		expect(actionCount).toBe(2);

		// Clicking the status line above it does not trigger the action.
		type(press(5, actionTermRow - 2));
		expect(actionCount).toBe(2);

		// The info overlay names the key, and it works there too.
		type("i");
		type("t");
		expect(actionCount).toBe(3);

		// Selecting an app pane without a PTY omits `enter interact`.
		expect(await typeUntil("j", "r restart")).not.toContain("enter interact");

		// Refreshing updates the sidebar notice when the remote run disconnects.
		const since = terminal.writes.length;
		connected = false;
		tui.refresh();
		expect(await frame("Disconnected", since)).toContain("[t] Start here");
	});
});

describe("RunTui search", () => {
	it("supports live `/` search in Overview and app panes with `n`/`N` and `Esc`", async () => {
		const { output, type, typeUntil, row, write } = openTui();
		output.line("api", "booted ok");
		output.line("api", "invoice #991 created");
		output.line("api", "health check ok");

		// Overview search filters and highlights matches.
		const overviewHit = await typeUntil("/invoice\r", "/invoice (1 matches)");
		expect(overviewHit).toContain("invoice #991");
		expect(overviewHit).not.toContain("health check ok");

		// Esc clears search while staying in Overview.
		expect(await typeUntil("\u001b", "health check ok")).not.toContain(
			"/invoice",
		);

		// App pane search scans xterm buffer and steps with n/N.
		await write(
			`${lines(0, 30)}needle-early\r\n${lines(30, 40)}needle-late\r\n`,
		);
		type("1");
		expect(await typeUntil("/needle\r", "/needle (2/2)")).toContain(
			"needle-late",
		);
		expect(await typeUntil("n", "/needle (1/2)")).toContain("needle-early");

		// First Esc clears search without leaving the api pane.
		type("\u001b");
		await until(() => !row(0).includes("/needle"));
		expect(row(0)).toContain("api");
	});

	it("scans the pane once for a pasted query, on Enter or at the end of the input", async () => {
		const { output, type, frame, write } = openTui();
		await write(`${lines(0, 40)}Invoice #42\r\n`);
		const buffer = output.screen("api").term.buffer.active;
		const getLine = buffer.getLine;
		let reads = 0;
		buffer.getLine = (row) => {
			reads++;
			return getLine.call(buffer, row);
		};
		try {
			type("1/invoice\r");
			expect(reads).toBe(buffer.length);
			type("/ #42");
			expect(reads).toBe(2 * buffer.length);
		} finally {
			buffer.getLine = getLine;
		}
		await frame("/invoice #42 (1/1)");
	});

	it("searches what the pane holds now, after a trim, a screen switch, a redraw or a reset", async () => {
		const { output, typeUntil, write } = openTui();
		await write("");
		const { rows, buffer } = output.screen("api").term;
		const depth = HEADLESS_SCREEN_SCROLLBACK;
		await write(
			`invoice first\r\n${lines(0, depth - 2)}invoice last\r\n${lines(depth, rows - 1)}`,
		);
		expect(buffer.active.baseY).toBe(depth);
		await typeUntil("1/invoice\r", "/invoice (2/2)");

		await write("another line\r\n");
		await typeUntil("n", "/invoice (1/1)");

		await write("\u001b[?1049halt screen");
		await typeUntil("n", "/invoice (0 matches)");
		await write("\u001b[?1049l");
		await typeUntil("n", "/invoice (1/1)");

		// A redraw can change the results without emitting a line.
		await write("invoice draft");
		await typeUntil("n", "/invoice (2/2)");
		await write("\r\u001b[Kpayment");
		await typeUntil("n", "/invoice (1/1)");

		await write(`\u001bc${lines(0, depth + rows)}`);
		await typeUntil("N", "/invoice (0 matches)");
	});

	it("keeps attached search current as a full tail shifts and finds matches past long prefixes", async () => {
		const { output, typeUntil } = openTui({ tailLines: 50 });
		output.line("api", "invoice #42");
		for (let i = 1; i < 50; i++) output.line("api", `request ${i}`);
		await typeUntil("1/invoice\r", "/invoice (1/1)");

		// The same array now holds different rows at every index.
		output.line("api", "no match");
		await typeUntil("n", "/invoice (0 matches)");

		output.line("api", `${"x".repeat(4096)}Invoice #99`);
		await typeUntil("N", "/invoice (1/1)");
	});

	it("refreshes search when an app row wraps differently after a resize", async () => {
		const { output, typeUntil, write } = openTui();
		await write(`${".".repeat(36)}invoice\r\n`);
		await typeUntil("1/invoice\r", "/invoice (1/1)");

		const screen = output.screen("api");
		screen.resize(39, screen.term.rows);
		await typeUntil("n", "/invoice (0 matches)");
	});
});
