import { pc } from "../colors";
import {
	colorizeName,
	formatPrefixedLine,
	formatSection,
	isBlankLogLine,
} from "../style";
import {
	type AppLogs,
	LOG_EVENT_PREFIX,
	type LogContextStart,
} from "./app-logs";
import { AppScreen, HEADLESS_SCREEN_SCROLLBACK } from "./app-screen";
import { forEachLine } from "./line-splitter";
import { type CapturedValue, stripTerminalOutput } from "./output-capture";

/**
 * Where a run's app output goes: one text feed per app that drives the
 * stream printer, the TUI's Overview and the log files alike, so the three
 * cannot disagree. Apps print into it (`line`), the supervisor reports what
 * happened to them (`state`, `capture`), and views subscribe.
 */

export type AppState = "starting" | "ready" | "stopped" | "failed";

export interface OutputLine {
	app: string;
	/** As the app printed it, colours included. */
	raw: string;
	/** What a person reads: no escapes. Goes to the log file and the Overview. */
	text: string;
	time: Date;
	/** A run event about the app ("ready", "stopped (exit 1)"), not its output. */
	event: boolean;
	/** Already on the user's terminal (a stream-mode attached app): log it, do not print it. */
	echoed?: boolean;
	/** An event stream mode prints too, styled as `raw`; other events reach only the logs and the TUI. */
	announced?: boolean;
	level?: "error" | "warn";
}

export interface AppStateDetail {
	state: AppState;
	/** "exit 1", "signal SIGTERM", "idle", "running", "ok". */
	detail?: string;
	/** Not essential: the run went on, and `r` / `buncargo restart` brings it back. */
	restartable?: boolean;
	/** Command hint shown in stream mode on failure (default: `buncargo restart <name>`). */
	rerunCommand?: string;
}

/** What came of asking a run to start an app it left out. */
export type StartReply =
	| { status: "started"; apps: readonly string[] }
	| { status: "refused"; reason: string };

/** Start an app the run left out (see {@link RunOutput.startApp}). */
export type StartApp = (name: string) => Promise<StartReply>;

export interface RunOutputListener {
	line?(line: OutputLine): void;
	state?(app: string, state: AppStateDetail): void;
	capture?(app: string, captured: CapturedValue): void;
	screen?(app: string, screen: AppScreen): void;
}

const TAIL_LINES = 50;

const ERROR =
	/\b(error|errors|failed|failure|exception|fatal|panic)\b|✗|✖|ERR!/i;
/** `TypeError: …`, `PrismaClientKnownRequestError`: one word, so not caught above. */
const NAMED_ERROR = /\b[A-Z]\w*(?:Error|Exception)\b/;
/** HTTP 5xx response lines from Next.js (`GET /path 500 in 42ms`) and HTTP servers. */
const HTTP_5XX =
	/(?:^|\s)(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\S+\s+5\d{2}(?:\s|$)|\s5\d{2}\s+in\s+\d+(?:\.\d+)?m?s\b|\bHTTP\/[\d.]+\s+5\d{2}\b/;
const WARN = /\bwarn(ing)?s?\b|⚠/i;

/** Level words a logger writes, by what `logs --errors` makes of them. */
const LEVEL_WORDS: Record<string, OutputLine["level"] | "info"> = {
	trace: "info",
	debug: "info",
	info: "info",
	notice: "info",
	warn: "warn",
	warning: "warn",
	error: "error",
	err: "error",
	fatal: "error",
	crit: "error",
	critical: "error",
	panic: "error",
};

/** A whole level word with any logger punctuation, e.g. `[warn]` or `INFO:`. */
const LEVEL_WORD = new RegExp(
	String.raw`(?:^|\s)[[(<]*(${Object.keys(LEVEL_WORDS).join("|")})[\])>:,]*(?=\s|$)`,
	"i",
);

/** Pino's numeric levels: 40 is warn, 50 error, 60 fatal. */
function numericLevel(value: number): OutputLine["level"] | "info" {
	if (value >= 50) return "error";
	if (value >= 40) return "warn";
	return "info";
}

/** `level=info`, `"level":"warn"`, `"level":30`: logfmt and JSON loggers. */
const KEYED_LEVEL = /\blevel["']?\s*[=:]\s*["']?([a-z]+|\d{2})\b/i;

/** How many leading words may come before the level: a timestamp, a `[scope]`, a pid. */
const LEVEL_SEARCH_WORDS = 4;
/** The head of a line the level is looked for in: every output line passes here. */
const LEVEL_SEARCH_CHARS = 120;

/**
 * The level a logger wrote at the head of the line (`INFO:`, `[WARN]`,
 * `[core] INFO:`, `2026-… ERROR …`) or as a key (`level=info`), or undefined
 * when it wrote none. A word counts when it is bracketed, ends in a colon or
 * is in capitals, so prose that starts with "info" is not a level.
 */
function explicitLevel(text: string): OutputLine["level"] | "info" | undefined {
	const keyed = KEYED_LEVEL.exec(text)?.[1];
	if (keyed !== undefined) {
		const asNumber = Number(keyed);
		if (!Number.isNaN(asNumber)) return numericLevel(asNumber);

		const key = keyed.toLowerCase();
		if (Object.hasOwn(LEVEL_WORDS, key)) return LEVEL_WORDS[key];
	}

	const head = text.trimStart().slice(0, LEVEL_SEARCH_CHARS);
	// Most app output has no level. Avoid splitting and normalizing the first
	// four words on every line of a build or HTTP access log.
	if (!LEVEL_WORD.test(head)) return undefined;
	for (const word of head.split(/\s+/, LEVEL_SEARCH_WORDS)) {
		const bare = LEVEL_WORD.exec(word)?.[1];
		if (!bare) continue;
		if (bare !== word || /^[A-Z]+$/.test(bare))
			return LEVEL_WORDS[bare.toLowerCase()];
	}
	return undefined;
}

/**
 * How a line reads: the level its logger wrote when there is one, so
 * `[core] INFO: Failed to read crontab` is not an error; otherwise by its
 * words.
 */
export function lineLevel(text: string): OutputLine["level"] {
	const explicit = explicitLevel(text);
	if (explicit !== undefined) return explicit === "info" ? undefined : explicit;

	if (ERROR.test(text) || NAMED_ERROR.test(text) || HTTP_5XX.test(text)) {
		return "error";
	}
	if (WARN.test(text)) return "warn";
	return undefined;
}

/** Past this, an unclosed `{` is not a block any more: the filter starts over. */
const MAX_BLOCK_LINES = 200;

function bracketBalance(text: string): number {
	let balance = 0;
	for (const char of text) {
		if (char === "{" || char === "[") balance++;
		else if (char === "}" || char === "]") balance--;
	}
	return balance;
}

/** Indented stack frame or chained cause following an error/warning line. */
const STACK_CONTINUATION = /^(?:\s+at\s|\s*Caused by:)/i;

function opensBlock(text: string): boolean {
	return /[{[]$/.test(text.trimEnd());
}

/**
 * Replay from a line outside any earlier block that also resets stack state.
 * An opener can only reach that line if its initial depth plus every intervening
 * bracket change is still positive. Check every possible opener within the
 * block limit, even one that might itself be inside another block.
 */
export const errorContextStart: LogContextStart = (previous) => {
	let reset: number | undefined;
	let older = 0;
	let balance = 0;
	for (const { offset, text } of previous) {
		if (reset !== undefined) {
			const change = /[{}[\]]/.test(text) ? bracketBalance(text) : 0;
			const reachesReset =
				opensBlock(text) && Math.max(change, 1) + balance > 0;
			if (!reachesReset) {
				balance += change;
				if (++older === MAX_BLOCK_LINES) return reset;
				continue;
			}
		}

		// A stack trace can run arbitrarily far back.
		reset = STACK_CONTINUATION.test(text) ? undefined : offset;
		older = 0;
		balance = 0;
	}
	return 0;
};

/**
 * A filter for one app's lines, in order, that keeps its errors (and warnings
 * when `includeWarnings` is set). A line that opens a structured block
 * (`[ERROR] job.completed {`) keeps the block with it, and stack frames right
 * after an error stay attached: `error_type: "Error",` alone is a fragment,
 * and inside an INFO block it is no error at all. Live output already has
 * its level, even when that level is undefined. Only classify plain text.
 */
export function createErrorFilter(
	options: { includeWarnings?: boolean } = {},
): (line: string | OutputLine) => boolean {
	const includeWarnings = options.includeWarnings === true;
	let depth = 0;
	let blockLines = 0;
	let keepBlock = false;
	let inStack = false;

	return (line) => {
		const text = typeof line === "string" ? line : line.text;
		if (depth > 0 && blockLines < MAX_BLOCK_LINES) {
			depth += bracketBalance(text);
			blockLines++;
			return keepBlock;
		}

		depth = 0;
		const level = typeof line === "string" ? lineLevel(text) : line.level;
		const isMatch = level === "error" || (includeWarnings && level === "warn");
		if (!isMatch && inStack && STACK_CONTINUATION.test(text)) {
			return true;
		}
		inStack = isMatch;

		if (opensBlock(text)) {
			depth = Math.max(bracketBalance(text), 1);
			blockLines = 0;
			keepBlock = isMatch;
		}

		return isMatch;
	};
}

const SCREEN_DROPPED =
	"Output dropped: the app printed faster than its screen could parse, so lines of this burst are missing here and in its log.";

/**
 * How apps get their output to the run: `pty`, every app under a
 * pseudo-terminal of its own (the TUI); `pipe`, prefixed pipes, with the
 * attached app on the real terminal (stream mode).
 */
export type AppTerminals = "pty" | "pipe";

/** What an app terminal gets with no pane to be sized to. */
export const defaultScreenSize = () => ({ cols: 80, rows: 24 });

export class RunOutput {
	readonly terminals: AppTerminals;
	/** The size a new app terminal gets. The TUI sizes them to its pane while it runs. */
	screenSize: () => { cols: number; rows: number } = defaultScreenSize;
	/**
	 * Bound by the spawner: what a view may ask of the run. `restart`
	 * resolves to whether the app's process was replaced (or task triggered),
	 * and rejects when the replacement failed. `stop` stops one app or cancels
	 * an active reactive task without ending the run.
	 */
	controls?: {
		restart(name: string): Promise<boolean>;
		stop(name: string): Promise<boolean>;
	};
	/**
	 * Bound by the run once its startup has settled: start `name`, an app it
	 * left out, with the apps it requires. Resolves once the start has begun
	 * (claimed, and spawning in the background), or with why the run cannot
	 * start it; rejects when it failed.
	 */
	get startApp(): StartApp | undefined {
		return this.boundStartApp;
	}
	set startApp(start: StartApp | undefined) {
		this.boundStartApp = start;
		if (start) this.startAppBound.resolve(start);
	}
	private boundStartApp?: StartApp;
	private readonly startAppBound = Promise.withResolvers<
		StartApp | undefined
	>();

	/**
	 * {@link startApp} once the run binds it, or `undefined` when the run
	 * ends first (this output closes): what a start asked for while the run
	 * is still starting (its seed, a later wave) waits on.
	 */
	whenStartAppBound(): Promise<StartApp | undefined> {
		return this.startAppBound.promise;
	}
	readonly screens = new Map<string, AppScreen>();
	readonly states = new Map<string, AppStateDetail>();
	/** Captured values per app, by capture name. */
	readonly captured = new Map<string, Map<string, string>>();
	private listeners = new Set<RunOutputListener>();
	private tails = new Map<string, string[]>();
	private droppedTailLines = new Map<string, number>();

	readonly logs?: AppLogs;
	private readonly tailLimit: number;

	constructor(options: {
		terminals: AppTerminals;
		logs?: AppLogs;
		/** Maximum plain lines kept per app for non-PTY panes (default: 50). */
		tailLines?: number;
	}) {
		this.terminals = options.terminals;
		this.logs = options.logs;
		this.tailLimit = options.tailLines ?? TAIL_LINES;
	}

	subscribe(listener: RunOutputListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** One complete line of an app's output. */
	line(
		app: string,
		raw: string,
		options: { echoed?: boolean; time?: Date } = {},
	): void {
		if (isBlankLogLine(raw)) return;
		const text = stripTerminalOutput(raw).replace(/\n/g, " ").trimEnd();
		if (!text.trim()) return;
		this.emit({
			app,
			raw,
			text,
			time: options.time ?? new Date(),
			event: false,
			echoed: options.echoed,
			level: lineLevel(text),
		});
	}

	/** A line buncargo says about an app. */
	event(
		app: string,
		text: string,
		level?: OutputLine["level"],
		time?: Date,
	): void {
		this.emit({
			app,
			raw: text,
			text,
			time: time ?? new Date(),
			event: true,
			level,
		});
	}

	/** An event stream mode prints as well, as `raw`. */
	announce(
		app: string,
		text: string,
		options: { raw: string; level?: OutputLine["level"] },
	): void {
		const { raw, level } = options;
		const time = new Date();
		this.emit({ app, raw, text, time, event: true, announced: true, level });
	}

	state(
		app: string,
		state: AppStateDetail,
		options: { quiet?: boolean } = {},
	): void {
		this.states.set(app, state);

		if (!options.quiet && state.state !== "starting") {
			const text =
				state.detail && state.detail !== state.state
					? `${state.state} (${state.detail})`
					: state.state;
			this.event(app, text, state.state === "failed" ? "error" : undefined);
		}

		for (const listener of this.listeners) listener.state?.(app, state);
	}

	capture(app: string, captured: CapturedValue): void {
		if (captured.as !== "event") {
			const values = this.captured.get(app) ?? new Map<string, string>();
			values.set(captured.name, captured.value);
			this.captured.set(app, values);
			this.event(app, `${captured.name}: ${captured.value}`);
		}

		for (const listener of this.listeners) listener.capture?.(app, captured);
	}

	/** The last lines an app printed, plain. */
	tail(app: string): readonly string[] {
		return this.tails.get(app) ?? [];
	}

	/**
	 * How many of the app's lines were dropped before the first of `tail`. Added
	 * to an index in `tail`, it numbers a line for good, also once others drop.
	 */
	tailStart(app: string): number {
		return this.droppedTailLines.get(app) ?? 0;
	}

	/** Drop buffered tail lines for `app` (used when clearing a non-PTY pane). */
	clearTail(app: string): void {
		this.countDropped(app, this.tail(app).length);
		this.tails.delete(app);
	}

	private countDropped(app: string, lines: number): void {
		this.droppedTailLines.set(app, this.tailStart(app) + lines);
	}

	/** The virtual screen of an app run under a pseudo-terminal. */
	screen(app: string): AppScreen {
		let screen = this.screens.get(app);
		if (!screen) {
			const { cols, rows } = this.screenSize();
			screen = new AppScreen(
				cols,
				rows,
				(text) => this.line(app, text),
				() => this.event(app, SCREEN_DROPPED, "warn"),
				this.terminals === "pipe"
					? { scrollback: HEADLESS_SCREEN_SCROLLBACK }
					: undefined,
			);
			this.screens.set(app, screen);
			for (const listener of this.listeners) listener.screen?.(app, screen);
		}
		return screen;
	}

	pipe(
		app: string,
		stream: NodeJS.ReadableStream | null,
		onText?: (text: string) => void,
	): void {
		forEachLine(stream, { onText, onLine: (line) => this.line(app, line) });
	}

	/**
	 * Emit what every app left on screen, then write the log files. Awaited
	 * before a view unsubscribes, or an app's last words reach neither.
	 */
	async close(): Promise<void> {
		// The run is ending: a start still waiting for its startup never comes.
		this.startAppBound.resolve(undefined);
		await Promise.all(
			[...this.screens.values()].map((screen) => screen.flush()),
		);
		this.logs?.flush();
	}

	/**
	 * Release every virtual terminal and listener once views have detached.
	 * Separate from {@link close} so a view (the TUI) can dispose its own
	 * markers before the underlying `@xterm/headless` terminals are freed;
	 * `tails` stays readable so failure reporting after `stop()` still sees
	 * each app's last lines.
	 */
	dispose(): void {
		for (const screen of this.screens.values()) screen.dispose();
		this.screens.clear();
		this.listeners.clear();
	}

	private emit(line: OutputLine): void {
		if (!line.event) {
			const tail = this.tails.get(line.app) ?? [];
			tail.push(line.text);
			if (tail.length > this.tailLimit) {
				tail.shift();
				this.countDropped(line.app, 1);
			}
			this.tails.set(line.app, tail);
		}

		this.logs?.write(
			line.app,
			line.event ? `${LOG_EVENT_PREFIX}${line.text}` : line.text,
			line.time,
		);

		for (const listener of this.listeners) listener.line?.(line);
	}
}

/**
 * Stream mode: each app's lines, prefixed with its name, on stdout. What CI,
 * agents and piped output get.
 */
export function printStream(
	output: RunOutput,
	options: { width: number; write?: (text: string) => void },
): () => void {
	const write = options.write ?? ((text) => process.stdout.write(text));
	let headerPrinted = false;
	return output.subscribe({
		line(line) {
			if (line.announced) {
				write(`${line.raw}\n`);
				return;
			}
			if (line.event || line.echoed) return;
			if (!headerPrinted) {
				headerPrinted = true;
				write(`\n${formatSection("Logs")}\n`);
			}
			write(formatPrefixedLine(line.app, line.raw, options.width));
		},
		state(app, { state, detail, restartable, rerunCommand }) {
			if (state !== "stopped" && state !== "failed") return;
			if (!restartable) return;

			const detailSuffix = detail && detail !== state ? ` (${detail})` : "";
			const hintLabel = rerunCommand ? "Run it again:" : "Restart it:";
			const hintCommand = rerunCommand ?? `buncargo restart ${app}`;
			const lines = [
				`  ${pc.red("✗")}  ${colorizeName(app)} ${state}${detailSuffix}; the rest of the run keeps going`,
				...lastErrorLines(output.tail(app)).map(
					(line) => `       ${pc.dim(line)}`,
				),
				`       ${pc.dim(hintLabel)} ${hintCommand}`,
			];
			write(`${lines.join("\n")}\n`);
		},
	});
}

/** The lines worth showing for a stopped app: its errors, else its last words. */
export function lastErrorLines(tail: readonly string[]): string[] {
	const errors = tail.filter(createErrorFilter());
	return (errors.length > 0 ? errors : tail).slice(-8);
}
