import {
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { format } from "node:util";
import type { IBuffer, IMarker } from "@xterm/headless";
import { clamp, getErrorMessage, mapValues, pick, typedSwitch } from "hanzio";
import { pc } from "../../core/colors";
import { openUrl } from "../../core/open-url";
import type { AppScreen } from "../../core/process/app-screen";
import {
	createErrorFilter,
	defaultScreenSize,
	type OutputLine,
	type RunOutput,
} from "../../core/process/run-output";
import { splitCommandLine } from "../../core/shell-quote";
import { colorizeName, formatHyperlink } from "../../core/style";
import { startWhenBound } from "../dev-late-start";
import { copyToClipboard } from "./clipboard";
import {
	fit,
	highlightColumns,
	highlightMatches,
	joinRows,
	layoutOverview,
	layoutSidebar,
	overviewPlainLine,
	type RowMap,
	renderFooter,
	renderHeaderRule,
	renderInfo,
	renderScreenRow,
	type SidebarEntry,
	type SidebarNotice,
	wholeRow,
	wrapJoint,
} from "./render";

// The run's terminal UI: a sidebar with the Overview and every app, and a
// main pane with either all apps' lines interleaved or one app's own
// terminal. Each app runs under its own pseudo-terminal sized to the pane
// (`RunOutput.screenSize`), so a full-screen app draws itself correctly
// here while the others keep running one keypress away.
//
// It owns the terminal while it runs: raw mode, the alternate screen, a hidden
// cursor, and stdout/console. Anything else printing would scribble over the
// frame, so it lands in the Overview as a `buncargo` line instead. `stop()`
// gives all of that back, and so does process exit, whatever caused it.

// The header and the rule under it; the pane's first row is terminal row 3 (1-based).
const PANE_TOP = 3;

/** A key an app or integration declared (`AppConfig.actions`). */
export interface TuiAction {
	app: string;
	key: string;
	label: string;
	/** Capture name whose value is the URL to open. */
	open: string;
}

interface RunTuiOptions {
	output: RunOutput;
	apps: readonly string[];
	/** Subset of `apps` entries that are finite reactive tasks (shown with `r run` and no interact mode). */
	taskNames: ReadonlySet<string>;
	/**
	 * Subset of `apps` the run left out: listed as not started until `r` or `s`
	 * starts one (`RunOutput.startApp`), then shown like any other app.
	 */
	leftOut: ReadonlySet<string>;
	/** Active profile name, shown subtly in the top-left header when set. */
	profile?: string;
	/** Live environment summary lines shown by the `i` / `?` info overlay. */
	info(): readonly string[];
	/** The URL `o` opens and `y` copies for an app (what BuncargoBar's open does). */
	urlFor(app: string): string | undefined;
	actions: readonly TuiAction[];
	/** The log file of an app, or the run's log directory for the Overview. */
	logPath(app: string | undefined): string | undefined;
	/**
	 * A status box pinned to the bottom of the sidebar (connected to an existing
	 * run), and what its action key, or a click on its action row, does.
	 */
	notice?: { box(): SidebarNotice; onAction(): void };
	/** Quit the run (`q`). */
	quit(): void;
	stdin: NodeJS.ReadStream;
	stdout: NodeJS.WriteStream;
	/** Where a selection or URL copy goes. Default: the system clipboard. */
	copy?(text: string): "clipboard" | "terminal";
	/** Open a URL or file in a browser; false when nothing could. Default: `openUrl`. */
	open?(target: string): boolean;
}

const SIDEBAR_MIN = 18;
const SIDEBAR_MAX = 32;
const FRAME_MS = 33;
const RESIZE_DEBOUNCE_MS = 60;
const MESSAGE_TTL_MS = 3_000;
const OVERVIEW_LINES = 10_000;
/** Slack before trimming Overview lines, avoiding O(N) `shift()` per line. */
const OVERVIEW_TRIM_SLACK = 500;
/** A plain tail can contain very long lines. Search those in full without retaining a second copy. */
const MAX_CACHED_ROW_CHARS = 2048;
/**
 * Leaving interact mode: Esc on its own, or Ctrl-] (what Turborepo and telnet
 * use, but out of reach on layouts where `]` needs Option). Arrow keys, Alt
 * combinations and mouse reports start with the same byte as Esc, so input is
 * read as keys rather than chunks: a sequence cut off at the end of a chunk
 * waits for the rest, and an Esc nothing follows within `ESC_WAIT_MS` is the
 * Esc key. The price: an app cannot be sent a bare Esc.
 */
const ESC = "\u001b";
const LEAVE = "\u001d";
const ESC_WAIT_MS = 30;

type Motion = "up" | "down" | "pgup" | "pgdn" | "home" | "end";

/**
 * Keys that move in every list and pane, before an app's own actions: the
 * arrows, `k`/`j`, and the escape sequences each terminal sends for them.
 */
const MOTION_KEYS = new Map<string, Motion>([
	["\u001b[A", "up"],
	["k", "up"],
	["\u001b[B", "down"],
	["j", "down"],
	["\u001b[5~", "pgup"],
	["\u001b[6~", "pgdn"],
	["\u001b[H", "home"],
	["\u001bOH", "home"],
	["\u001b[1~", "home"],
	["\u001b[F", "end"],
	["\u001bOF", "end"],
	["\u001b[4~", "end"],
]);

/**
 * The info overlay's further motions. A pane scrolls half a page on Ctrl-U
 * and Ctrl-D too, but reads `g`/`G` only after the app's own actions.
 */
const INFO_MOTION_KEYS = new Map<string, Motion>([
	["\u0015", "pgup"],
	["\u0004", "pgdn"],
	["g", "home"],
	["G", "end"],
]);

/**
 * Mouse reporting (SGR encoding, with drags): the wheel scrolls the pane, a
 * click selects in the sidebar, and a drag in the pane selects text, which
 * the TUI copies itself, the way tmux does: the terminal cannot select while
 * it reports the mouse (Option- or Shift-drag still selects natively).
 */
const MOUSE_ON = "\u001b[?1000h\u001b[?1002h\u001b[?1006h";
const MOUSE_OFF = "\u001b[?1000l\u001b[?1002l\u001b[?1006l";
const ENTER_SCREEN = `\u001b[?1049h\u001b[?25l\u001b[H\u001b[2J${MOUSE_ON}`;
const LEAVE_SCREEN = `${MOUSE_OFF}\u001b[0m\u001b[?25h\u001b[?1049l`;
/** DEC Mode 2026 synchronized output: prevents flicker during fast scroll/resize. */
const SYNC_START = "\u001b[?2026h";
const SYNC_END = "\u001b[?2026l";
/** Lines one wheel notch scrolls. */
const WHEEL_LINES = 3;

/** One key: a CSI sequence (arrows, function keys, mouse reports), an SS3 key, an Alt combination, or one character. */
const KEY =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: keys are escape sequences
	/\u001b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\u001bO[\s\S]|\u001b[^[O\u001b]|[\s\S]/g;
/** The start of a key cut off at the end of the input so far. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: keys are escape sequences
const PARTIAL = /\u001b(?:\[[\x30-\x3f]*[\x20-\x2f]*|O)?$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: mouse reports are escape sequences
const MOUSE = /^\u001b\[<(\d+);(\d+);(\d+)([Mm])$/;

/**
 * One end of a selection, held by what it points at rather than where that
 * is now: an Overview line, a marker on the app's buffer row (the alternate
 * screen has no scrollback and takes no markers, so there it is the row), or
 * for an app without a terminal the line's number (`RunOutput.tailStart`).
 */
interface SelectionEnd {
	col: number;
	line?: OutputLine;
	marker?: IMarker;
	row?: number;
	tailLine?: number;
}

interface SearchSnapshot {
	app: string;
	source: IBuffer | readonly string[];
	rows: (string | undefined)[];
	/** Size of the old scrollback or plain tail, before new output. */
	length: number;
	/** The last scrollback row. Rows on screen can be redrawn in place. */
	marker?: IMarker;
	changes: number;
}

/** Reuse only rows known to have survived since the previous search. */
function survivingRows(
	snapshot: SearchSnapshot | undefined,
	source: SearchSnapshot["source"],
): SearchSnapshot["rows"] {
	if (!snapshot || snapshot.source !== source) return [];
	const { length, marker, rows } = snapshot;
	if ("getLine" in source) {
		if (!marker || marker.isDisposed) return [];
		const trimmed = length - (marker.line + 1);
		return rows.slice(trimmed, length);
	}

	// Each non-event line appends one row, shifting the full tail in place.
	const trimmed = length + snapshot.changes - source.length;
	return rows.slice(trimmed);
}

type SigintListener = (signal: "SIGINT") => void;

/**
 * Route SIGINT to `onInterrupt` alone until the returned release, which puts
 * the process's own listeners back. The pager gets the terminal in cooked
 * mode, so Ctrl-C there signals this whole process group: without this it
 * would end the run instead of closing the pager. Bun signals the listeners
 * directly, so they have to be moved aside rather than filtered.
 */
function holdInterrupts(onInterrupt: () => void): () => void {
	// Each held listener, and whether it was added with `once`.
	const held = new Map<SigintListener, boolean>(
		process.listeners("SIGINT").map((listener) => [listener, false]),
	);
	process.removeAllListeners("SIGINT");
	process.on("SIGINT", onInterrupt);
	const real = {
		on: process.on,
		addListener: process.addListener,
		prependListener: process.prependListener,
		once: process.once,
		prependOnceListener: process.prependOnceListener,
		off: process.off,
		removeListener: process.removeListener,
	};
	// A listener added meanwhile is held too: it would otherwise fire on the
	// Ctrl-C that closes the pager.
	const hold = (method: keyof typeof real, once: boolean) =>
		function (
			this: NodeJS.Process,
			event: string | symbol,
			listener: SigintListener,
		) {
			if (event !== "SIGINT") return real[method].call(this, event, listener);
			held.set(listener, once);
			return this;
		} as typeof process.on;
	// A listener its owner removes meanwhile (the run ended while the pager
	// was open) is not put back: removing one that is held aside would
	// otherwise do nothing, and the release would revive it.
	const forget = function (
		this: NodeJS.Process,
		event: string | symbol,
		listener: SigintListener,
	) {
		if (event === "SIGINT") held.delete(listener);
		return real.removeListener.call(this, event, listener);
	} as typeof process.removeListener;
	Object.assign(process, {
		on: hold("on", false),
		addListener: hold("addListener", false),
		prependListener: hold("prependListener", false),
		once: hold("once", true),
		prependOnceListener: hold("prependOnceListener", true),
		off: forget,
		removeListener: forget,
	});
	let released = false;
	return () => {
		if (released) return;
		released = true;
		Object.assign(process, real);
		process.off("SIGINT", onInterrupt);
		for (const [listener, once] of held)
			if (once) process.once("SIGINT", listener);
			else process.on("SIGINT", listener);
	};
}

/**
 * Where keys go: buncargo's own bindings, the selected app (interact mode),
 * the "open/copy which app?" list, live search input, or the info overlay.
 * One value, so no two can be on at once.
 */
type InputMode =
	| { kind: "navigate" }
	| { kind: "interact" }
	| { kind: "picker"; index: number; intent: "open" | "copy" }
	| { kind: "search"; previousScroll: number }
	/** `lines` are read as it opens and on `refresh()`: log chatter must never run sync disk I/O. */
	| { kind: "info"; scroll: number; lines: readonly string[] };

const KEYBINDING_INFO: readonly string[] = [
	"",
	pc.bold(" Keybindings"),
	`  ${pc.bold("↑↓ / j k")}      Select Overview, app, or task`,
	`  ${pc.bold("0..9")}          Jump directly to Overview (0) or pane 1..9`,
	`  ${pc.bold("Enter")}         Interact with selected app (${pc.bold("Esc")} / ${pc.bold("Ctrl-]")} to leave)`,
	`  ${pc.bold("/")}             Search logs (${pc.bold("n")}/${pc.bold("N")} next/prev match, ${pc.bold("Esc")} clear)`,
	`  ${pc.bold("e")}             Overview: toggle errors & warnings (with full blocks)`,
	`  ${pc.bold("w")}             Overview: toggle line wrapping`,
	`  ${pc.bold("r")}             Restart selected app (start off app, or run reactive task)`,
	`  ${pc.bold("s")}             Stop / start selected app (or cancel running task)`,
	`  ${pc.bold("c")}             Clear current pane`,
	`  ${pc.bold("o / y")}         Open / copy app URL (picker in Overview)`,
	`  ${pc.bold("l")}             Open log in $PAGER (merged log in Overview)`,
	`  ${pc.bold("b / [")}         Collapse or expand the sidebar`,
	`  ${pc.bold("Ctrl-U / D")}    Scroll half-page up / down (${pc.bold("g")}/${pc.bold("G")}, ${pc.bold("Home")}/${pc.bold("End")})`,
	`  ${pc.bold("i / ?")}         Toggle this environment info overlay`,
	`  ${pc.bold("q / Ctrl-C")}    Quit the run`,
];

export class RunTui {
	private selected = 0;
	private mode: InputMode = { kind: "navigate" };
	private errorsOnly = false;
	private wrapOverview = false;
	private sidebarHidden = false;
	private sidebarOffset = 0;
	private searchQuery = "";
	private searchMatchRows: number[] = [];
	private searchMatchCursor = -1;
	/** Lowercase rows of just the app being searched. */
	private searchSnapshot?: SearchSnapshot;
	/** Text selected in a pane, in display columns. */
	private selection?: {
		/** The app whose pane it is in; undefined for the Overview. */
		pane: string | undefined;
		/** The app buffer it was made in: a switch to the other one ends it. */
		buffer?: string;
		anchor: SelectionEnd;
		head: SelectionEnd;
		/** The mouse position the head was taken at. */
		at: string;
		dragging: boolean;
	};
	/** Input that may be the start of a key still arriving. */
	private pending = "";
	private escTimer?: ReturnType<typeof setTimeout>;
	private message: string | undefined;
	private messageTimer?: ReturnType<typeof setTimeout>;
	private resizeTimer?: ReturnType<typeof setTimeout>;
	/** How far each pane is scrolled back, in lines; the Overview's key is `undefined`. */
	private scroll = new Map<string | undefined, number>();
	/**
	 * An app pane scrolled back is held by a marker on its top row, so new
	 * output (and a trimmed scrollback) does not move what it shows.
	 */
	private anchors = new Map<string | undefined, IMarker>();
	private unread = new Set<string>();
	private lines: OutputLine[] = [];
	/** Per-app stateful block/stack filters so `e` keeps structured error blocks whole. */
	private errorFilters = new Map<string, (line: OutputLine) => boolean>();
	private errorMatched = new WeakSet<OutputLine>();
	private filteredOverviewCache?: OutputLine[];
	private frame: string[] = [];
	private dirty = true;
	private timer?: ReturnType<typeof setTimeout>;
	private lastRender = 0;
	private active = false;
	/** Set while `$PAGER` has the terminal: nothing is drawn, no key is read. */
	private pager?: Bun.Subprocess;
	/** Gives back what the pager held: the run's own SIGINT listeners, and the merged log. */
	private releasePager?: () => void;
	private writeDisposables: Array<{ dispose(): void }> = [];
	private unsubscribe?: () => void;
	private restoreOutput?: () => void;
	private readonly stdin: NodeJS.ReadStream;
	private readonly stdout: NodeJS.WriteStream;
	private readonly onInput = (data: Buffer | string) =>
		this.input(String(data));
	private readonly onResize = () => {
		// Debounce xterm buffer reflows and child SIGWINCH storms during window drags.
		clearTimeout(this.resizeTimer);
		this.resizeTimer = setTimeout(
			() => this.resizeScreens(),
			RESIZE_DEBOUNCE_MS,
		);
		this.resizeTimer.unref();
		this.repaint();
	};
	/**
	 * A crash gives the terminal back before Bun prints the error, or leaving
	 * the alternate screen at exit would erase it. A rejection has no monitor
	 * event: restore, then rethrow, so it still prints and exits 1.
	 */
	private readonly onExit = () => this.stop();
	private readonly onRejection = (reason: unknown) => {
		this.stop();
		throw reason;
	};

	constructor(private readonly options: RunTuiOptions) {
		this.stdin = options.stdin;
		this.stdout = options.stdout;
	}

	/** Left out by the run, and not started since. */
	private notStarted(app: string): boolean {
		const { leftOut, output } = this.options;
		return leftOut.has(app) && !output.states.has(app);
	}

	/** A reactive task's pane, rather than an app's. */
	private isTask(app: string): boolean {
		return this.options.taskNames.has(app);
	}

	/** The app's URL; a task, or an app not started, has none. */
	private urlOf(app: string): string | undefined {
		if (this.isTask(app) || this.notStarted(app)) return undefined;
		return this.options.urlFor(app);
	}

	/** Whether keys can go to `app`: it has a terminal, and is no task. */
	private canInteract(app: string): boolean {
		return !this.isTask(app) && this.options.output.screens.has(app);
	}

	private startLeftOut(app: string): void {
		const { output } = this.options;
		// Still starting (its seed, a later wave): started once that is done.
		this.flash(
			output.startApp
				? `Starting ${app}…`
				: `${app} starts once the run's startup is done…`,
		);
		// The run ended first: nothing to start, nothing to say.
		const started = startWhenBound(output, app, () => {});
		void started.then(
			(reply) => {
				if (!reply) return;
				// The rest of a refusal is in the Overview.
				if (reply.status === "refused") {
					const [firstLine] = reply.reason.split("\n", 1);
					this.flash(firstLine);
				} else if (reply.apps.length === 0) {
					this.flash(`${app} is already starting`);
				} else if (reply.apps.length > 1) {
					this.flash(`Starting ${reply.apps.join(", ")}…`);
				}
			},
			(error: unknown) =>
				this.flash(`${app} could not start: ${getErrorMessage(error)}`),
		);
	}

	/** Pane size every app's terminal gets (clamped to a usable PTY minimum). */
	paneSize(): { cols: number; rows: number } {
		const render = this.renderPaneSize();
		return {
			cols: Math.max(20, render.cols),
			rows: Math.max(4, render.rows),
		};
	}

	/** Exact available main-pane area inside the current terminal frame. */
	private renderPaneSize(): { cols: number; rows: number } {
		const { cols, rows } = this.size();
		const side = this.sidebarWidth();
		const gutter = side > 0 ? 1 : 0;
		return {
			cols: Math.max(1, cols - side - gutter),
			rows: Math.max(0, rows - PANE_TOP),
		};
	}

	private forgetSearchRows(app?: string): void {
		if (app !== undefined && this.searchSnapshot?.app !== app) return;
		this.searchSnapshot?.marker?.dispose();
		this.searchSnapshot = undefined;
	}

	private noteSearchOutput(app: string): void {
		if (this.searchSnapshot?.app === app) this.searchSnapshot.changes++;
	}

	private hookScreen(name: string, screen: AppScreen): void {
		this.writeDisposables.push(
			screen.term.onResize(() => this.forgetSearchRows(name)),
			screen.term.buffer.onBufferChange(() => this.forgetSearchRows(name)),
			screen.term.onWriteParsed(() => {
				this.noteSearchOutput(name);
				this.invalidatePane(name);
			}),
		);
	}

	start(): void {
		// Twice would subscribe twice, and capture the captured writes as the
		// terminal's own.
		if (this.active) return;

		const { output } = this.options;
		output.screenSize = () => this.paneSize();
		for (const [name, screen] of output.screens) this.hookScreen(name, screen);

		this.unsubscribe = output.subscribe({
			line: (line) => {
				if (!line.event) this.noteSearchOutput(line.app);
				// Overview renders `line.text`, never `line.raw`: dropping `raw`
				// roughly halves the memory the buffered lines hold.
				const stored = line.raw ? { ...line, raw: "" } : line;
				if (this.classifyOverviewError(stored)) this.errorMatched.add(stored);
				const isShown = this.matchesOverviewFilter(stored);

				this.lines.push(stored);
				if (isShown) this.filteredOverviewCache?.push(stored);
				if (this.lines.length >= OVERVIEW_LINES + OVERVIEW_TRIM_SLACK) {
					this.lines = this.lines.slice(-OVERVIEW_LINES);
					this.filteredOverviewCache = undefined;
					const oldest = this.maxScrollFor(undefined);
					if (this.scrollOf(undefined) > oldest)
						this.scrollTo(undefined, oldest);
				}

				// Only an app has a sidebar row to mark; buncargo's own lines do not.
				const selected = this.selectedApp();
				const newlyUnread =
					line.level === "error" &&
					selected !== line.app &&
					this.options.apps.includes(line.app) &&
					!this.unread.has(line.app);
				if (newlyUnread) this.unread.add(line.app);

				// Keep a scrolled-back Overview or non-PTY app pane where it is.
				const overview = this.scrollOf(undefined);
				if (overview > 0 && isShown) this.scrollTo(undefined, overview + 1);
				const onPipes = !output.screens.has(line.app);
				const back = this.scrollOf(line.app);
				if (onPipes && !line.event && back > 0) {
					// Past the tail's cap, the oldest kept line is as far back as it goes.
					const oldest = this.maxScrollFor(line.app);
					this.scrollTo(line.app, Math.min(back + 1, oldest));
				}

				// A pseudo-terminal's pane redraws once its screen has parsed the output.
				this.invalidatePane(undefined);
				if (onPipes) this.invalidatePane(line.app);
				if (newlyUnread && this.sidebarWidth() > 0) this.invalidate();
			},
			state: () => this.refresh(),
			capture: () => this.refresh(),
			screen: (name, screen) => {
				this.forgetSearchRows(name);
				this.hookScreen(name, screen);
				this.invalidatePane(name);
			},
		});
		this.captureOutput();
		this.active = true;

		this.write(ENTER_SCREEN);
		this.stdin.setRawMode?.(true);
		this.stdin.resume();
		this.stdin.on("data", this.onInput);
		this.stdout.on("resize", this.onResize);

		process.on("exit", this.onExit);
		process.on("uncaughtExceptionMonitor", this.onExit);
		process.on("unhandledRejection", this.onRejection);
		this.invalidate();
	}

	stop(): void {
		if (!this.active) return;
		this.active = false;

		// An open pager would hold the terminal past the run.
		this.pager?.kill();
		this.releasePager?.();
		clearTimeout(this.timer);
		this.timer = undefined;
		clearTimeout(this.escTimer);
		clearTimeout(this.messageTimer);
		clearTimeout(this.resizeTimer);
		this.unsubscribe?.();

		// Apps restarted from here on have no pane to be sized to.
		this.options.output.screenSize = defaultScreenSize;
		for (const anchor of this.anchors.values()) anchor.dispose();
		this.anchors.clear();
		for (const disposable of this.writeDisposables) disposable.dispose();
		this.writeDisposables = [];
		this.forgetSearchRows();
		this.clearSelection();
		this.lines = [];
		this.errorFilters.clear();
		this.filteredOverviewCache = undefined;
		this.frame = [];

		this.stdin.off("data", this.onInput);
		this.stdout.off("resize", this.onResize);
		process.off("exit", this.onExit);
		process.off("uncaughtExceptionMonitor", this.onExit);
		process.off("unhandledRejection", this.onRejection);

		this.restoreTerminal();
		this.restoreOutput?.();
		this.stdin.pause();
	}

	private classifyOverviewError(line: OutputLine): boolean {
		if (line.event) return line.level !== undefined;
		let filter = this.errorFilters.get(line.app);
		if (!filter) {
			filter = createErrorFilter({ includeWarnings: true });
			this.errorFilters.set(line.app, filter);
		}
		return filter(line);
	}

	private matchesOverviewFilter(line: OutputLine): boolean {
		if (this.errorsOnly && !this.errorMatched.has(line)) return false;
		if (!this.searchQuery) return true;
		const needle = this.searchQuery.toLowerCase();
		return (
			line.text.toLowerCase().includes(needle) ||
			line.app.toLowerCase().includes(needle)
		);
	}

	/** Show `text` in the footer. An answer that comes after `stop()` has none to go in. */
	private flash(text: string, autoClear = true): void {
		if (!this.active) return;
		this.clearMessage();
		this.message = text;
		if (autoClear) {
			this.messageTimer = setTimeout(() => {
				this.message = undefined;
				this.invalidate();
			}, MESSAGE_TTL_MS);
			this.messageTimer.unref();
		}
		this.invalidate();
	}

	private clearMessage(): void {
		clearTimeout(this.messageTimer);
		this.message = undefined;
	}

	/** Sync, so it also works from a process `exit` handler. */
	private restoreTerminal(): void {
		try {
			this.stdin.setRawMode?.(false);
		} catch {
			// Not a terminal any more.
		}
		try {
			const fd = (this.stdout as { fd?: number }).fd;
			if (fd === undefined) this.stdout.write(LEAVE_SCREEN);
			else writeSync(fd, LEAVE_SCREEN);
		} catch {
			// Nothing to restore on.
		}
	}

	/**
	 * Route console and stdout/stderr writes into the Overview while the TUI
	 * owns the screen. The TUI itself writes through the saved originals.
	 */
	private captureOutput(): void {
		const { output } = this.options;
		const print = (text: string) => {
			for (const line of text.split("\n")) output.line("buncargo", line);
		};
		const saved = {
			stdout: process.stdout.write,
			stderr: process.stderr.write,
			console: pick(console, ["log", "info", "warn", "error", "debug"]),
		};
		this.write = this.stdout.write.bind(this.stdout);

		// Both Writable overloads: a caller awaiting the callback must not hang.
		const capture = ((
			chunk: string | Uint8Array,
			encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
			callback?: (error?: Error | null) => void,
		) => {
			print(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
			const done =
				typeof encodingOrCallback === "function"
					? encodingOrCallback
					: callback;
			if (done) queueMicrotask(() => done(null));
			return true;
		}) as typeof process.stdout.write;

		process.stdout.write = capture;
		process.stderr.write = capture;
		const printArgs = (...args: unknown[]) => print(format(...args));
		Object.assign(
			console,
			mapValues(saved.console, () => printArgs),
		);

		this.restoreOutput = () => {
			process.stdout.write = saved.stdout;
			process.stderr.write = saved.stderr;
			Object.assign(console, saved.console);
		};
	}

	/** The terminal's own write, taken before `captureOutput` replaces it. */
	private write: (text: string) => void = (text) => this.stdout.write(text);

	private size(): { cols: number; rows: number } {
		return { cols: this.stdout.columns || 100, rows: this.stdout.rows || 30 };
	}

	/** Request a redraw (e.g. when the sidebar notice changes outside an output event). */
	refresh(): void {
		if (this.mode.kind === "info") {
			this.mode = { ...this.mode, lines: this.infoLines() };
		}
		this.invalidate();
	}

	/** 0 while the sidebar is hidden: by the user, or so body rows never wrap on a very narrow terminal. */
	private sidebarWidth(): number {
		const { cols } = this.size();
		if (this.sidebarHidden || cols < SIDEBAR_MIN + 21) return 0;

		const longest = Math.max(
			0,
			...this.options.apps.map((name) => name.length),
		);
		const min = this.options.notice ? 24 : SIDEBAR_MIN;
		return Math.min(clamp(longest + 14, min, SIDEBAR_MAX), cols - 21);
	}

	/** The sidebar as it is drawn, which is also what a click lands on. */
	private layoutSidebar(width: number, height: number) {
		return layoutSidebar(
			this.sidebarEntries(),
			this.selected,
			width,
			height,
			this.sidebarOffset,
			this.options.notice?.box(),
		);
	}

	/** The app whose pane is shown; `undefined` while the Overview is. */
	private selectedApp(): string | undefined {
		return this.selected === 0
			? undefined
			: this.options.apps[this.selected - 1];
	}

	/** The app's own terminal; none for the Overview or an app on plain pipes. */
	private screenOf(app: string | undefined): AppScreen | undefined {
		return app === undefined ? undefined : this.options.output.screens.get(app);
	}

	/** Redraw if this pane is on screen: the info overlay covers every one. */
	private invalidatePane(app: string | undefined): void {
		if (this.selectedApp() === app && this.mode.kind !== "info") {
			this.invalidate();
		}
	}

	private invalidate(): void {
		this.dirty = true;
		if (!this.active || this.pager || this.timer) return;

		const wait = Math.max(0, FRAME_MS - (performance.now() - this.lastRender));
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.render();
		}, wait);
	}

	/** Size every app's terminal to the pane now. */
	private resizeScreens(): void {
		clearTimeout(this.resizeTimer);
		const pane = this.paneSize();
		for (const screen of this.options.output.screens.values()) {
			screen.resize(pane.cols, pane.rows);
		}
		this.repaint();
	}

	/** Draw every row again: what is on screen is not the last frame any more. */
	private repaint(): void {
		this.frame = [];
		this.invalidate();
	}

	private input(data: string): void {
		if (this.pager) return;
		clearTimeout(this.escTimer);

		data = this.pending + data;
		const partial = PARTIAL.exec(data);
		this.pending = partial?.[0] ?? "";
		this.keys(data.slice(0, partial?.index).match(KEY) ?? []);

		// Only time tells a lone Esc from the start of a longer key.
		if (this.pending) {
			this.escTimer = setTimeout(() => {
				const key = this.pending;
				this.pending = "";
				this.keys([key]);
			}, ESC_WAIT_MS);
		}
	}

	private keys(keys: readonly string[]): void {
		// Keys typed into the app, sent in one write when a non-typed key or the end arrives.
		let typed = "";
		const send = () => {
			const app = this.selectedApp();
			if (typed && app) {
				// Typing answers what is live: back to the bottom, where the
				// app's cursor is.
				this.scrollTo(app, 0);
				this.screenOf(app)?.input(typed);
			}
			typed = "";
		};
		for (const key of keys) {
			if (this.pager) break;
			const mouse = MOUSE.exec(key);
			// Mouse reports are ours (the wheel scrolls the pane): an app that
			// never asked for them must not receive them as typed input.
			if (mouse) {
				if (this.mode.kind !== "picker") this.mouse(mouse);
				continue;
			}
			// Any key, in any mode, ends what the last one left on screen.
			this.clearMessage();
			this.clearSelection();
			if (this.mode.kind !== "interact") {
				this.key(key);
			} else if (key === ESC || key === LEAVE) {
				send();
				this.mode = { kind: "navigate" };
			} else {
				typed += key;
			}
		}

		send();
		this.invalidate();
	}

	private openInfo(): void {
		this.mode = { kind: "info", scroll: 0, lines: this.infoLines() };
	}

	private infoLines(): string[] {
		const lines = [...this.options.info(), ...KEYBINDING_INFO];
		const action = this.options.notice?.box().action;
		if (action) {
			lines.push(
				`  ${pc.bold(action.key.padEnd(13))} ${action.label} (in this terminal)`,
			);
		}
		return lines;
	}

	/** Scroll the info overlay by `lines` from what it shows, which a resize can have moved. */
	private scrollInfo(
		info: Extract<InputMode, { kind: "info" }>,
		lines: number,
	): void {
		const paneRows = Math.max(1, this.renderPaneSize().rows);
		const max = Math.max(0, info.lines.length - paneRows);
		const shown = Math.min(info.scroll, max);
		this.mode = { ...info, scroll: clamp(shown + lines, 0, max) };
	}

	/** A key while buncargo has the keyboard: in interact mode `keys()` sends it to the app. */
	private key(key: string): void {
		const app = this.selectedApp();

		typedSwitch(this.mode, "kind", {
			interact: () => {},
			navigate: () => this.navigate(key, app),
			picker: ({ index, intent }) => {
				const targets = this.urlTargets();
				const motion = MOTION_KEYS.get(key);
				if (motion === "up" || motion === "down") {
					const to = motion === "up" ? index - 1 : index + 1;
					this.mode = {
						kind: "picker",
						index: clamp(to, 0, Math.max(0, targets.length - 1)),
						intent,
					};
					return;
				}

				// Enter acts on the highlighted app; any other key closes the list.
				const target = key === "\r" ? targets[index] : undefined;
				this.mode = { kind: "navigate" };
				if (target) this.useUrl(intent, target);
			},
			search: ({ previousScroll }) => {
				if (key === "\r") {
					this.mode = { kind: "navigate" };
				} else if (key === ESC || key === "\u0003") {
					this.mode = { kind: "navigate" };
					this.clearSearch();
					const max = this.maxScrollFor(app);
					this.scrollTo(app, clamp(previousScroll, 0, max));
				} else if (key === "\u007f" || key === "\b") {
					this.updateSearch(this.searchQuery.slice(0, -1), app);
				} else if (key === "\u0015") {
					this.updateSearch("", app);
				} else if (key.length === 1 && key >= " ") {
					// Ignore escape sequences and control characters in search input.
					this.updateSearch(this.searchQuery + key, app);
				}
			},
			info: (info) => {
				const motion = MOTION_KEYS.get(key) ?? INFO_MOTION_KEYS.get(key);
				if (key === ESC || key === "i" || key === "?" || key === "q") {
					this.mode = { kind: "navigate" };
				} else if (key === "\u0003") {
					this.options.quit();
				} else if (key === this.options.notice?.box().action.key) {
					// The overlay names this key, so it works here too.
					this.mode = { kind: "navigate" };
					this.options.notice.onAction();
				} else if (motion) {
					// A page is half the pane here; `g`/`G` go to either end.
					const half = Math.max(1, Math.floor(this.renderPaneSize().rows / 2));
					const by: Record<Motion, number> = {
						up: -1,
						down: 1,
						pgup: -half,
						pgdn: half,
						home: -Infinity,
						end: Infinity,
					};
					this.scrollInfo(info, by[motion]);
				}
			},
		});
	}

	private navigate(key: string, app: string | undefined): void {
		const count = this.options.apps.length + 1;
		const visibleRows = Math.max(1, this.renderPaneSize().rows);
		const halfPage = Math.max(1, Math.floor(visibleRows / 2));
		const page = Math.max(1, visibleRows - 1);

		// End: back to the live bottom. Home: the oldest line kept.
		const motion = MOTION_KEYS.get(key);
		if (motion) {
			typedSwitch(motion, {
				up: () => this.select((this.selected - 1 + count) % count),
				down: () => this.select((this.selected + 1) % count),
				pgup: () => this.scrollBy(page),
				pgdn: () => this.scrollBy(-page),
				home: () => this.scrollBy(Number.MAX_SAFE_INTEGER),
				end: () => this.scrollTo(app, 0),
			});
			return;
		}

		switch (key) {
			case ESC:
				if (this.searchQuery) this.clearSearch();
				else this.select(0);
				return;
			case "\r":
				if (app && this.canInteract(app)) this.mode = { kind: "interact" };
				return;
			case "\u0015": // Ctrl-U: half-page up
				this.scrollBy(halfPage);
				return;
			case "\u0004": // Ctrl-D: half-page down
				this.scrollBy(-halfPage);
				return;
			case "/":
				this.mode = { kind: "search", previousScroll: this.scrollOf(app) };
				return;
			case "?":
				this.openInfo();
				return;
			case "[":
				this.toggleSidebar();
				return;
			case "e":
				if (!app) {
					this.errorsOnly = !this.errorsOnly;
					this.filteredOverviewCache = undefined;
					this.scrollTo(undefined, 0);
				}
				return;
			case "o":
				this.openOrPickUrl(app, "open");
				return;
			case "r":
				if (app && this.notStarted(app)) {
					this.startLeftOut(app);
				} else if (app) {
					this.triggerRestart(app, "Restarting");
				}
				return;
			case "l":
				void this.openLog(app);
				return;
			case "\u000c":
				this.frame = [];
				return;
			case "q":
			case "\u0003":
				this.options.quit();
				return;
		}

		// App-declared actions (e.g. Shopify `p` preview, `g` GraphiQL) win over
		// convenience keys so user configs never break.
		const action = this.liveActions().find((entry) => entry.key === key);
		if (action) {
			this.open(action.url);
			return;
		}

		if (key >= "0" && key <= "9") {
			const idx = Number(key);
			if (idx < count) this.select(idx);
			return;
		}

		if (key === this.options.notice?.box().action.key) {
			this.options.notice.onAction();
			return;
		}

		switch (key) {
			case "s":
				if (app) this.toggleStopStart(app);
				return;
			case "c":
				this.clearPane(app);
				return;
			case "y":
				this.openOrPickUrl(app, "copy");
				return;
			case "w":
				if (!app) {
					this.wrapOverview = !this.wrapOverview;
					this.flash(this.wrapOverview ? "Line wrap on" : "Line wrap off");
				}
				return;
			case "b":
				this.toggleSidebar();
				return;
			case "i":
				this.openInfo();
				return;
			case "g":
				this.scrollBy(Number.MAX_SAFE_INTEGER);
				return;
			case "G":
				this.scrollTo(app, 0);
				return;
			case "n":
				if (app && this.searchQuery) this.stepAppSearch(app, -1);
				return;
			case "N":
				if (app && this.searchQuery) this.stepAppSearch(app, 1);
				return;
		}
	}

	private toggleSidebar(): void {
		this.sidebarHidden = !this.sidebarHidden;
		this.clearSelection();
		this.resizeScreens();
	}

	private openOrPickUrl(
		app: string | undefined,
		intent: "open" | "copy",
	): void {
		if (app) {
			if (this.notStarted(app)) {
				this.flash(`${app} is not started; r or s starts it`);
				return;
			}
			const url = this.urlOf(app);
			if (url) this.useUrl(intent, [app, url]);
			else this.flash(`${app} has no URL`);
			return;
		}

		const targets = this.urlTargets();
		if (targets.length === 0) {
			this.flash("No app has a URL yet");
		} else if (intent === "copy" && targets.length === 1) {
			this.useUrl(intent, targets[0]);
		} else {
			this.mode = { kind: "picker", index: 0, intent };
		}
	}

	private useUrl(intent: "open" | "copy", [app, url]: [string, string]): void {
		if (intent === "open") this.open(url);
		else this.flash(`Copied ${app} URL: ${url}${this.copy(url)}`);
	}

	/** Copy `text`, returning how, for the message: "" or " (through the terminal)". */
	private copy(text: string): string {
		const where = this.options.copy
			? this.options.copy(text)
			: copyToClipboard(text, (sequence) => this.write(sequence));
		return where === "terminal" ? " (through the terminal)" : "";
	}

	/** Restart an app or run a task; `verb` is what the footer calls the restart. */
	private triggerRestart(app: string, verb: "Starting" | "Restarting"): void {
		const restart = this.options.output.controls?.restart;
		const isTask = this.isTask(app);
		const action = isTask ? "run" : "restart";
		if (!restart) {
			this.flash(`${app} cannot ${action} until the run has started its apps`);
			return;
		}

		this.flash(`${isTask ? "Running" : verb} ${app}…`);
		void restart(app).then(
			(replaced) => {
				if (replaced) return;
				this.flash(
					isTask
						? `${app} cannot run right now`
						: `${app} cannot restart (reused from another terminal)`,
				);
			},
			(error: unknown) =>
				this.flash(`${app} failed to ${action}: ${getErrorMessage(error)}`),
		);
	}

	/** A task not running, or an app stopped or failed: `s` starts it. */
	private isStopped(app: string): boolean {
		const state = this.options.output.states.get(app);
		if (this.isTask(app)) return state?.detail !== "running";
		return state?.state === "stopped" || state?.state === "failed";
	}

	private toggleStopStart(app: string): void {
		if (this.notStarted(app)) {
			this.startLeftOut(app);
			return;
		}

		if (this.isStopped(app)) {
			this.triggerRestart(app, "Starting");
			return;
		}

		const stop = this.options.output.controls?.stop;
		if (!stop) {
			this.flash(`${app} cannot stop until the run has started its apps`);
			return;
		}

		this.flash(`Stopping ${app}…`, false);
		void stop(app).then(
			(stopped) => {
				const latest = this.options.output.states.get(app)?.state;
				if (stopped) {
					this.flash(`Stopped ${app}`);
				} else if (this.isTask(app)) {
					this.flash(`${app} is not running`);
				} else if (latest === "starting") {
					this.flash(`${app} cannot stop while starting`);
				} else if (latest === "stopped") {
					this.flash(`${app} is already stopped`);
				} else {
					this.flash(`${app} cannot stop (reused from another terminal)`);
				}
			},
			(error: unknown) =>
				this.flash(`Could not stop ${app}: ${getErrorMessage(error)}`),
		);
	}

	private clearPane(app: string | undefined): void {
		this.clearSelection();
		if (!app) {
			this.lines = [];
			this.errorFilters.clear();
			this.filteredOverviewCache = undefined;
			this.scrollTo(undefined, 0);
			this.flash("Cleared Overview");
			return;
		}
		if (this.notStarted(app)) {
			this.flash(`${app} is not started`);
			return;
		}

		const screen = this.screenOf(app);
		const refusal = `${app} uses full-screen mode and cannot be cleared`;
		if (screen?.term.buffer.active.type === "alternate") {
			this.flash(refusal);
			return;
		}
		this.scrollTo(app, 0);
		if (screen) {
			// Its pane redraws once the clear is parsed; the app can have gone
			// full-screen by then.
			void screen.clear().then((cleared) => {
				if (!cleared) this.flash(refusal);
			});
		} else {
			this.options.output.clearTail(app);
		}
		this.clearAppMatches();
		this.flash(`Cleared ${app}`);
	}

	private clearAppMatches(): void {
		this.forgetSearchRows();
		this.searchMatchRows = [];
		this.searchMatchCursor = -1;
	}

	private clearSearch(): void {
		this.searchQuery = "";
		this.clearAppMatches();
		this.filteredOverviewCache = undefined;
	}

	private updateSearch(query: string, app: string | undefined): void {
		this.searchQuery = query;
		this.filteredOverviewCache = undefined;
		if (app) this.refreshAppSearch(app, true);
		else this.scrollTo(undefined, 0);
	}

	private matchingAppRows(app: string): number[] {
		const term = this.screenOf(app)?.term;
		const buffer = term?.buffer.active;
		const source = buffer ?? this.options.output.tail(app);
		if (this.searchSnapshot?.source !== source || this.searchSnapshot.changes) {
			const rows = survivingRows(this.searchSnapshot, source);
			this.forgetSearchRows();
			const hasHistory = buffer?.type === "normal" && buffer.baseY > 0;
			this.searchSnapshot = {
				app,
				source,
				rows,
				length: buffer?.baseY ?? source.length,
				marker: hasHistory
					? term?.registerMarker(-buffer.cursorY - 1)
					: undefined,
				changes: 0,
			};
		}

		// Translating and lowercasing the whole scrollback on every key stalls a paste.
		const { rows } = this.searchSnapshot;
		const needle = this.searchQuery.toLowerCase();
		const matches: number[] = [];
		for (let row = 0; row < source.length; row++) {
			let text = rows[row];
			if (text === undefined) {
				const raw =
					"getLine" in source
						? (source.getLine(row)?.translateToString(true) ?? "")
						: source[row];
				text = raw.toLowerCase();
				if (text.length <= MAX_CACHED_ROW_CHARS) rows[row] = text;
			}
			if (text.includes(needle)) matches.push(row);
		}
		return matches;
	}

	private refreshAppSearch(app: string, jumpToLatest: boolean): void {
		if (!this.searchQuery) {
			this.clearAppMatches();
			return;
		}
		const matches = this.matchingAppRows(app);
		this.searchMatchRows = matches;
		if (matches.length === 0) {
			this.searchMatchCursor = -1;
		} else if (jumpToLatest || this.searchMatchCursor >= matches.length) {
			this.searchMatchCursor = matches.length - 1;
			this.scrollToAppRow(app, matches[this.searchMatchCursor]);
		}
	}

	private stepAppSearch(app: string, delta: number): void {
		this.refreshAppSearch(app, false);
		const total = this.searchMatchRows.length;
		if (total === 0) {
			this.flash(`No matches for "${this.searchQuery}"`);
			return;
		}
		this.searchMatchCursor =
			this.searchMatchCursor < 0
				? total - 1
				: (this.searchMatchCursor + delta + total) % total;
		this.scrollToAppRow(app, this.searchMatchRows[this.searchMatchCursor]);
	}

	/** Bring content row `row` to the middle of `app`'s pane, as far as it scrolls. */
	private scrollToAppRow(app: string, row: number): void {
		const paneRows = Math.max(1, this.renderPaneSize().rows);
		const max = this.maxScrollFor(app);
		const top = clamp(row - Math.floor(paneRows / 2), 0, max);
		this.scrollTo(app, max - top);
	}

	/**
	 * A mouse report: the wheel scrolls, a click in the sidebar selects, and a
	 * drag in the pane selects text, copied when the button is released.
	 */
	private mouse(match: RegExpMatchArray): void {
		const button = Number(match[1]) & ~0b11100; // drop Shift/Alt/Ctrl
		const column = Number(match[2]);
		const row = Number(match[3]);
		const pressed = match[4] === "M";

		if (button === 64 || button === 65) {
			const back = button === 64 ? WHEEL_LINES : -WHEEL_LINES;
			if (this.mode.kind === "info") this.scrollInfo(this.mode, -back);
			else this.scrollBy(back);
		} else if (button === 0 && pressed) {
			this.clearSelection();

			const side = this.sidebarWidth();
			if (side > 0 && column <= side) {
				if (this.mode.kind === "interact") return;

				// A hit leaves the info overlay or search, as a key press does.
				const sidebar = this.layoutSidebar(side, this.renderPaneSize().rows);
				const hit = sidebar.hitAt(row - PANE_TOP);
				if (sidebar.hitAction(row - PANE_TOP)) {
					this.mode = { kind: "navigate" };
					this.options.notice?.onAction();
				} else if (hit !== undefined) {
					this.mode = { kind: "navigate" };
					this.select(hit);
				}
				return;
			}

			if (this.mode.kind === "info") return;

			const end = this.endAt(column, row);
			const app = this.selectedApp();
			if (end) {
				this.selection = {
					pane: app,
					buffer: this.screenOf(app)?.term.buffer.active.type,
					anchor: end,
					head: end,
					at: `${column};${row}`,
					dragging: true,
				};
			}
		} else if (this.selection?.dragging && (button === 32 || !pressed)) {
			// A drag, or the release that ends it, moves the head. A pointer
			// that has not moved keeps the text it was on, even if output
			// scrolled other text under it since.
			const end =
				this.selection.at === `${column};${row}`
					? undefined
					: this.endAt(column, row);
			if (end) {
				this.selection.at = `${column};${row}`;
				if (this.selection.head !== this.selection.anchor)
					this.selection.head.marker?.dispose();
				this.selection.head = end;
			}
			if (pressed) return;

			this.selection.dragging = false;
			const range = this.orderedSelection();
			if (!range) return;
			const { start, end: last } = range;
			const isEmpty = start.row === last.row && start.col === last.col;
			if (isEmpty) this.clearSelection();
			else this.copySelection(range);
		}
	}

	/** A selection end at a mouse position in the pane. */
	private endAt(column: number, row: number): SelectionEnd | undefined {
		const point = this.pointAt(column, row);
		if (!point) return undefined;

		const app = this.selectedApp();
		if (!app) {
			const line = this.overviewLines()[point.row];
			return line && { col: point.col, line };
		}

		const term = this.screenOf(app)?.term;
		if (!term) {
			const tailLine = this.options.output.tailStart(app) + point.row;
			return { col: point.col, tailLine };
		}

		const buffer = term.buffer.active;
		if (buffer.type === "alternate") return { col: point.col, row: point.row };

		const marker = term.registerMarker(
			point.row - (buffer.baseY + buffer.cursorY),
		);
		return marker && { col: point.col, marker };
	}

	/** The content row a selection end points at now, if it still exists. */
	private resolve(end: SelectionEnd): number | undefined {
		if (end.line) {
			const index = this.overviewLines().indexOf(end.line);
			return index < 0 ? undefined : index;
		}
		if (end.marker) return end.marker.isDisposed ? undefined : end.marker.line;

		const app = this.selectedApp();
		if (end.tailLine !== undefined && app) {
			const index = end.tailLine - this.options.output.tailStart(app);
			return index < 0 ? undefined : index;
		}
		return end.row;
	}

	private clearSelection(): void {
		this.selection?.anchor.marker?.dispose();
		this.selection?.head.marker?.dispose();
		this.selection = undefined;
	}

	/** Where a mouse position falls in the shown pane's content, clamped to it. */
	private pointAt(
		column: number,
		row: number,
	): { row: number; col: number } | undefined {
		const pane = this.renderPaneSize();
		if (pane.rows === 0) return undefined;
		const side = this.sidebarWidth();
		const paneStartCol = side > 0 ? side + 2 : 1;
		const x = clamp(column - paneStartCol, 0, pane.cols - 1);
		const y = clamp(row - PANE_TOP, 0, pane.rows - 1);

		const rowMap = this.rowMap(pane);
		const mapped = rowMap[y] ?? rowMap.find((entry) => entry !== undefined);
		if (!mapped) return undefined;
		const col = mapped.plainStart + Math.max(0, x - mapped.visualIndent);
		const last = Math.max(mapped.plainStart, mapped.plainEnd - 1);
		return { row: mapped.lineIndex, col: Math.min(col, last) };
	}

	private overviewLayout(pane: { cols: number; rows: number }) {
		return layoutOverview(this.overviewLines(), {
			width: pane.cols,
			height: pane.rows,
			scroll: this.scrollOf(undefined),
			nameWidth: this.overviewNameWidth(),
			wrap: this.wrapOverview,
			query: this.searchQuery,
		});
	}

	/**
	 * The content each row of the shown pane draws: Overview lines, rows of the
	 * app's buffer, or without a terminal the lines it printed, at the bottom.
	 */
	private rowMap(pane: { cols: number; rows: number }) {
		const app = this.selectedApp();
		if (!app) return this.overviewLayout(pane).rowMap;
		// Its pane says how to start it, which is no content of the app.
		if (this.notStarted(app)) return [];

		const buffer = this.screenOf(app)?.term.buffer.active;
		if (!buffer) {
			const { length } = this.options.output.tail(app);
			const top = Math.max(0, length - this.scrollOf(app)) - pane.rows;
			return Array.from({ length: pane.rows }, (_, y) =>
				top + y < 0 ? undefined : wholeRow(top + y),
			);
		}
		const top = Math.max(0, buffer.baseY - this.scrollOf(app));
		return Array.from({ length: pane.rows }, (_, y) => wholeRow(top + y));
	}

	/**
	 * The selection in content rows, first point first. One whose text is gone
	 * (trimmed, cleared, or the app switched screens under it) ends here
	 * rather than attaching to whatever replaced it.
	 */
	private orderedSelection() {
		const selection = this.selection;
		if (!selection) return undefined;
		const buffer = this.screenOf(this.selectedApp())?.term.buffer.active.type;

		const anchor = this.resolve(selection.anchor);
		const head = this.resolve(selection.head);
		if (
			anchor === undefined ||
			head === undefined ||
			buffer !== selection.buffer
		) {
			this.clearSelection();
			return undefined;
		}

		const a = { row: anchor, col: selection.anchor.col };
		const b = { row: head, col: selection.head.col };
		return a.row < b.row || (a.row === b.row && a.col <= b.col)
			? { start: a, end: b }
			: { start: b, end: a };
	}

	private copySelection(range: {
		start: { row: number; col: number };
		end: { row: number; col: number };
	}): void {
		const app = this.selectedApp();
		const nameWidth = this.overviewNameWidth();
		const lines = this.overviewLines();
		const buffer = this.screenOf(app)?.term.buffer.active;
		const tail = app ? this.options.output.tail(app) : [];
		// Whole lines, not what fits on screen: a cut-off line copies in full.
		const fullRow = (row: number): string => {
			if (!app) return overviewPlainLine(lines[row], nameWidth);
			if (!buffer) return tail[row];
			return buffer.getLine(row)?.translateToString(true) ?? "";
		};

		// The app's terminal is the pane's size: the width it wraps at.
		const { cols } = this.paneSize();
		// Ending at the pane's edge (where a cut-off line shows "…") means
		// the rest of the line too; when Overview wrap is on, every column is visible.
		const isCutOff = app !== undefined || !this.wrapOverview;
		const toEdge = isCutOff && range.end.col >= cols - 1;

		let text = "";
		// How the row being added continues the one above, when the app
		// wrapped it there with a real newline.
		let joint: string | undefined;
		for (let row = range.start.row; row <= range.end.row; row++) {
			const full = fullRow(row);
			const from = row === range.start.row ? range.start.col : 0;
			const piece =
				row === range.end.row && !toEdge
					? Bun.sliceAnsi(full, from, range.end.col + 1)
					: Bun.sliceAnsi(full, from);

			text = joint === undefined ? text + piece : joinRows(text, joint, piece);
			joint = undefined;
			if (row === range.end.row) break;

			// A row the terminal wrapped continues as it is. A line it had to
			// wrap came from an app that does not wrap its own output.
			const next = buffer?.getLine(row + 1);
			if (next?.isWrapped) continue;
			if (next && !buffer?.getLine(row)?.isWrapped)
				joint = wrapJoint(full, next.translateToString(true), cols);
			if (joint === undefined) text = `${text.trimEnd()}\n`;
		}

		text = text.trimEnd();
		if (!text) return;

		const route = this.copy(text);
		const count = text.split("\n").length;
		const size = count === 1 ? `${text.length} characters` : `${count} lines`;
		this.flash(`Copied ${size}${route}`);
	}

	private select(index: number): void {
		if (index !== this.selected) {
			this.clearSelection();
			this.clearSearch();
		}
		this.selected = index;
		const app = this.selectedApp();
		if (app) this.unread.delete(app);
	}

	private maxScrollFor(app: string | undefined): number {
		const visibleRows = Math.max(1, this.renderPaneSize().rows);
		if (!app) {
			const count = this.overviewLines().length;
			return this.wrapOverview
				? Math.max(0, count - 1)
				: Math.max(0, count - visibleRows);
		}
		const screen = this.screenOf(app);
		if (screen) return screen.term.buffer.active.baseY;
		return Math.max(0, this.options.output.tail(app).length - visibleRows);
	}

	private scrollBy(lines: number): void {
		const app = this.selectedApp();
		const max = this.maxScrollFor(app);
		this.scrollTo(app, clamp(this.scrollOf(app) + lines, 0, max));
	}

	/** How many lines `app`'s pane, or the Overview, is scrolled back now. */
	private scrollOf(app: string | undefined): number {
		const anchor = this.anchors.get(app);
		const buffer = this.screenOf(app)?.term.buffer.active;
		if (!anchor || !buffer) return this.scroll.get(app) ?? 0;

		// Its row was trimmed away: the oldest one kept is the closest.
		if (anchor.isDisposed) return buffer.baseY;
		return Math.max(0, buffer.baseY - anchor.line);
	}

	/**
	 * Scroll `app`'s pane, or the Overview, to `lines` back. An app's pane is
	 * held by a marker on its top row, so it stays on the same text while the
	 * app prints; the Overview's lines are counted as they arrive instead
	 * (`start()`).
	 */
	private scrollTo(app: string | undefined, lines: number): void {
		this.anchors.get(app)?.dispose();
		this.anchors.delete(app);
		this.scroll.set(app, lines);

		const term = this.screenOf(app)?.term;
		const buffer = term?.buffer.active;
		if (!term || !buffer || lines === 0 || buffer.type === "alternate") return;

		const top = buffer.baseY - lines;
		const anchor = term.registerMarker(top - (buffer.baseY + buffer.cursorY));
		if (anchor) this.anchors.set(app, anchor);
	}

	/**
	 * Open `target` here or, with no browser on this machine (a remote
	 * server), copy it instead: over OSC 52 it reaches the clipboard of the
	 * machine the terminal is on, where the browser is.
	 */
	private open(target: string): void {
		if ((this.options.open ?? openUrl)(target)) {
			this.flash(`Opened ${target}`);
			return;
		}
		this.flash(
			`No browser on this machine; copied ${target}${this.copy(target)}`,
		);
	}

	/** Every app's log in `dir` as one temporary file, in time order; undefined when there is nothing to show. */
	private mergeLogs(dir: string): string | undefined {
		const entries: Array<{ time: string; line: string }> = [];
		const nameWidth = this.overviewNameWidth();
		const readLog = (file: string) => {
			const app = file.slice(0, -".log".length).padEnd(nameWidth);
			for (const row of readFileSync(join(dir, file), "utf8").split("\n")) {
				const space = row.indexOf(" ");
				if (space <= 0) continue;
				const time = row.slice(0, space);
				const line = `${time.slice(11, 19)} ${app}  ${row.slice(space + 1)}`;
				entries.push({ time, line });
			}
		};

		try {
			for (const file of readdirSync(dir).sort()) {
				if (!file.endsWith(".log")) continue;
				try {
					readLog(file);
				} catch {
					// Rotated since the listing: the others are still worth showing.
				}
			}
			if (entries.length === 0) return undefined;

			entries.sort((a, b) => a.time.localeCompare(b.time));
			const merged = join(dir, `.overview-${process.pid}.tmp`);
			const lines = entries.map((entry) => entry.line);
			writeFileSync(merged, `${lines.join("\n")}\n`);
			return merged;
		} catch {
			return undefined;
		}
	}

	private async openLog(app: string | undefined): Promise<void> {
		const path = this.options.logPath(app);
		if (!path) {
			this.flash("No log file");
			return;
		}

		this.options.output.logs?.flush();
		const merged = app ? undefined : this.mergeLogs(path);
		if (!app && !merged) {
			this.open(path);
			return;
		}

		// Hand the terminal to the pager, then take it back. The pager reads
		// the keys meanwhile: this process stops reading stdin altogether.
		clearTimeout(this.escTimer);
		this.pending = "";
		this.stdin.off("data", this.onInput);
		this.stdin.pause();
		this.restoreTerminal();

		const releaseInterrupts = holdInterrupts(() => this.pager?.kill());
		this.releasePager = () => {
			releaseInterrupts();
			try {
				if (merged) rmSync(merged, { force: true });
			} catch {
				// Best-effort temp cleanup.
			}
		};
		const command = splitCommandLine(process.env.PAGER?.trim() || "less +G");
		try {
			this.pager = Bun.spawn([...command, merged ?? path], {
				stdio: ["inherit", "inherit", "inherit"],
			});
			await this.pager.exited;
		} catch {
			this.flash(`Could not run ${command[0]}`);
		} finally {
			this.releasePager();
			this.pager = undefined;

			// The run may have ended while the pager was open: then the
			// terminal is the user's again and must stay restored.
			if (this.active) {
				this.write(ENTER_SCREEN);
				this.stdin.setRawMode?.(true);
				this.stdin.on("data", this.onInput);
				this.stdin.resume();
				this.repaint();
			}
		}
	}

	private urlTargets(): [string, string][] {
		return this.options.apps.flatMap((app) => {
			const url = this.urlOf(app);
			return url ? [[app, url]] : [];
		});
	}

	private liveActions(): (TuiAction & { url: string })[] {
		return this.options.actions.flatMap((action) => {
			const url = this.options.output.captured
				.get(action.app)
				?.get(action.open);
			return url ? [{ ...action, url }] : [];
		});
	}

	private overviewNameWidth(): number {
		return Math.max(8, ...this.options.apps.map((name) => name.length));
	}

	private overviewLines(): OutputLine[] {
		if (!this.errorsOnly && !this.searchQuery) return this.lines;
		this.filteredOverviewCache ??= this.lines.filter((line) =>
			this.matchesOverviewFilter(line),
		);
		return this.filteredOverviewCache;
	}

	private sidebarEntries(): SidebarEntry[] {
		return this.options.apps.map((name) => {
			const state = this.options.output.states.get(name);
			return {
				name,
				state: this.notStarted(name) ? "off" : state?.state,
				detail: state?.detail,
				unread: this.unread.has(name),
				kind: this.isTask(name) ? "task" : "app",
			};
		});
	}

	private render(): void {
		if (!this.active || this.pager || !this.dirty) return;

		this.dirty = false;
		this.lastRender = performance.now();

		const { cols, rows } = this.size();
		const side = this.sidebarWidth();
		const pane = this.renderPaneSize();
		const app = this.selectedApp();

		let body: string[];
		if (pane.rows === 0) {
			body = [];
		} else if (side > 0) {
			const sidebar = this.layoutSidebar(side, pane.rows);
			this.sidebarOffset = sidebar.nextOffset;
			const main = this.renderMain(app, pane);
			body = sidebar.rows.map(
				(left, index) => `${left}${pc.dim("│")}${main[index] ?? ""}`,
			);
		} else {
			body = this.renderMain(app, pane);
		}

		// Too short for the rule, the header keeps the footer; for the footer, only itself.
		const next = [this.header(app, side, cols)];
		if (rows >= PANE_TOP) next.push(renderHeaderRule(side, cols));
		if (rows > 1) next.push(...body, this.footer(app, cols));

		let out = "";
		next.forEach((row, index) => {
			if (this.frame[index] !== row) out += `\u001b[${index + 1};1H${row}`;
		});
		this.frame = next;

		// The app's own cursor, where it is, while keys go to it.
		const screen =
			this.mode.kind === "interact" ? this.screenOf(app) : undefined;
		if (screen?.cursorVisible && this.scrollOf(app) === 0 && pane.rows > 0) {
			const buffer = screen.term.buffer.active;
			const paneStartCol = side > 0 ? side + 2 : 1;
			const cursorRow = Math.min(buffer.cursorY + PANE_TOP, rows - 1);
			const cursorCol = Math.min(paneStartCol + buffer.cursorX, cols);
			out += `\u001b[${cursorRow};${cursorCol}H\u001b[?25h`;
		} else {
			out += "\u001b[?25l";
		}

		this.write(`${SYNC_START}${out}${SYNC_END}`);
	}

	private renderMain(
		app: string | undefined,
		pane: { cols: number; rows: number },
	): string[] {
		const overlay = typedSwitch(
			this.mode,
			"kind",
			{
				info: ({ lines, scroll }) =>
					renderInfo(lines, pane.cols, pane.rows, scroll),
				picker: ({ index: picked, intent }) => {
					const prompt =
						intent === "copy" ? " Copy which app URL?" : " Open which app?";
					const choices = this.urlTargets().map(([name, url], index) => {
						const label =
							index === picked
								? pc.inverse(` ${name} `)
								: ` ${colorizeName(name)} `;
						return `${label} ${pc.dim(url)}`;
					});
					const lines = [pc.bold(prompt), ...choices];
					return renderInfo(lines, pane.cols, pane.rows, 0);
				},
			},
			() => undefined,
		);
		if (overlay) return overlay;

		if (!app) {
			const { rows, rowMap } = this.overviewLayout(pane);
			return this.highlight(rows, pane.cols, rowMap);
		}

		if (this.notStarted(app)) {
			const lines = [
				` ${colorizeName(app)} is not part of this run yet.`,
				pc.dim(` Press ${pc.bold("r")} or ${pc.bold("s")} to start it.`),
			];
			return renderInfo(lines, pane.cols, pane.rows, 0);
		}

		const marked = (row: string) =>
			highlightMatches(row, this.searchQuery, pane.cols);

		const rowMap = this.rowMap(pane);
		// No terminal for this app: show the lines it printed.
		const buffer = this.screenOf(app)?.term.buffer.active;
		if (!buffer) {
			const tail = this.options.output.tail(app);
			const rows = rowMap.map((mapped) =>
				mapped
					? marked(fit(tail[mapped.lineIndex], pane.cols))
					: " ".repeat(pane.cols),
			);
			return this.highlight(rows, pane.cols, rowMap);
		}

		const cell = buffer.getNullCell();
		const rows = rowMap.map((mapped) => {
			const line = mapped && buffer.getLine(mapped.lineIndex);
			return marked(renderScreenRow(line, pane.cols, cell));
		});
		return this.highlight(rows, pane.cols, rowMap);
	}

	/** The pane's rows with the selection, if it is in this pane, reversed. */
	private highlight(
		rows: string[],
		width: number,
		rowMap: readonly (RowMap | undefined)[],
	): string[] {
		if (this.selection?.pane !== this.selectedApp()) return rows;

		const range = this.orderedSelection();
		if (!range) return rows;

		return rows.map((row, y) => {
			const mapped = rowMap[y];
			const inRange =
				mapped !== undefined &&
				mapped.lineIndex >= range.start.row &&
				mapped.lineIndex <= range.end.row;
			if (!inRange) return row;

			const selStart =
				mapped.lineIndex === range.start.row ? range.start.col : 0;
			const selEnd =
				mapped.lineIndex === range.end.row
					? range.end.col + 1
					: Number.MAX_SAFE_INTEGER;
			const from =
				mapped.visualIndent + Math.max(0, selStart - mapped.plainStart);
			const spanCap = Math.min(mapped.plainEnd, selEnd) - mapped.plainStart;
			const to = Math.min(width, mapped.visualIndent + spanCap);
			return from < to ? highlightColumns(row, from, to, width) : row;
		});
	}

	private header(app: string | undefined, side: number, cols: number): string {
		const badge = pc.inverse(pc.bold(" buncargo "));
		const title =
			this.mode.kind === "info"
				? ` ${pc.bold("Environment & Keys")}  ${pc.dim("↑↓ scroll · Esc close")}`
				: this.paneTitle(app);
		if (side === 0) return fit(`${badge}${title}`, cols);

		const profileTag = this.options.profile
			? ` ${pc.dim(this.options.profile)}`
			: "";
		const left = fit(`${badge}${profileTag}`, side);
		return `${left}${pc.dim("│")}${fit(title, Math.max(0, cols - side - 1))}`;
	}

	private paneTitle(app: string | undefined): string {
		let title: string;
		let matches: string;
		if (app) {
			const url = this.urlOf(app);
			// A link the terminal opens on its own machine, which is where the
			// browser is when buncargo runs on a remote server.
			const address = url
				? `  ${formatHyperlink(url, pc.cyan(url), true)}`
				: "";
			title = `${colorizeName(app)}${address}`;
			const found = this.searchMatchRows.length;
			matches =
				found === 0 ? "0 matches" : `${this.searchMatchCursor + 1}/${found}`;
		} else {
			const filter = this.errorsOnly
				? pc.yellow("  errors and warnings only")
				: "";
			const wrap = this.wrapOverview ? pc.dim("  wrap") : "";
			title = `Overview${filter}${wrap}`;
			matches = `${this.overviewLines().length} matches`;
		}

		const search = this.searchQuery
			? pc.cyan(`  /${this.searchQuery} (${matches})`)
			: "";
		const back = this.scrollOf(app);
		const scrolledBack =
			back > 0 ? pc.yellow(`  ↑ ${back} lines · End to follow`) : "";
		const interacting =
			this.mode.kind === "interact"
				? pc.green("  keys go to the app · Esc to leave")
				: "";
		return ` ${title}${search}${scrolledBack}${interacting}`;
	}

	private footer(app: string | undefined, cols: number): string {
		const text = typedSwitch(this.mode, "kind", {
			search: () => {
				const matches = (app ? this.searchMatchRows : this.overviewLines())
					.length;
				const hint = pc.dim(`${matches} matches · Enter apply · Esc cancel`);
				return `${pc.cyan("/")}${this.searchQuery}${pc.inverse(" ")}  ${hint}`;
			},
			info: () =>
				`${pc.bold("↑↓ / Ctrl-U D")} scroll · ${pc.bold("i / Esc")} close`,
			picker: ({ intent }) =>
				`${pc.bold("↑↓")} choose · ${pc.bold("Enter")} ${intent} · ${pc.bold("Esc")} cancel`,
			interact: () =>
				this.message ||
				`${pc.green("●")} interacting with ${app} · ${pc.bold("Esc")} back to buncargo`,
			navigate: () => this.message,
		});
		if (text) return fit(` ${text}`, cols);

		return renderFooter(
			// Each hint starts with its key.
			this.hints(app).map((hint) => hint.replace(/^\S+/, pc.bold)),
			this.liveActions(),
			cols,
		);
	}

	/** The footer's keys for the selected app, or the Overview's. */
	private hints(app: string | undefined): string[] {
		// A declared app action on the same key wins it; the box stays clickable.
		const noticeAction = this.options.notice?.box().action;
		const noticeHint =
			noticeAction &&
			!this.liveActions().some((action) => action.key === noticeAction.key)
				? [`${noticeAction.key} ${noticeAction.label.toLowerCase()}`]
				: [];
		if (!app) {
			return [
				"↑↓ select",
				...noticeHint,
				"/ find",
				"e errors",
				"o open",
				"y copy",
				"l logs",
				"i info",
				"q quit",
			];
		}
		if (this.notStarted(app)) {
			return [
				"↑↓ select",
				"r start",
				...noticeHint,
				"i info",
				"esc overview",
				"q quit",
			];
		}

		const isTask = this.isTask(app);
		const isStopped = this.isStopped(app);

		return [
			"↑↓ select",
			...(this.canInteract(app) ? ["enter interact"] : []),
			...(this.urlOf(app) ? ["o open"] : []),
			isTask ? "r run" : "r restart",
			// `r run` is what starts an idle task.
			...(isTask && isStopped ? [] : [isStopped ? "s start" : "s stop"]),
			...noticeHint,
			"/ find",
			...(this.searchQuery ? ["n/N match"] : []),
			"l log",
			"i info",
			"q quit",
		];
	}
}
