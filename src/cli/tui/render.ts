import type { IBufferCell, IBufferLine } from "@xterm/headless";
import { clamp, typedSwitch } from "hanzio";
import { pc } from "../../core/colors";
import type { AppState, OutputLine } from "../../core/process/run-output";
import { colorizeName } from "../../core/style";

// Pure pieces of the TUI's frame: every function returns rows of exactly the
// width asked for, so the frame can be diffed row by row.

/** `text` (ANSI allowed) in at most `width` columns, ending in `…` when cut. */
function truncate(text: string, width: number): string {
	// Long lines bypass full-string `Bun.stringWidth` because `Bun.sliceAnsi`
	// stops once `width` columns have been emitted.
	const needsDirectSlice = text.length > Math.max(width * 2, 256);
	return needsDirectSlice || Bun.stringWidth(text) > width
		? Bun.sliceAnsi(text, 0, width, "…")
		: text;
}

/** `text` (ANSI allowed) cut or padded to exactly `width` columns. */
export function fit(text: string, width: number): string {
	if (width <= 0) return "";

	const cut = truncate(text, width);
	const pad = width - Bun.stringWidth(cut);
	return `${cut}\u001b[0m${" ".repeat(Math.max(0, pad))}`;
}

/**
 * The SGR parameters for one xterm color, or `undefined` for the default color.
 * `base` is 30 for a foreground and 40 for a background.
 */
function color(code: number, rgb: boolean, palette: boolean, base: number) {
	if (rgb) {
		const red = (code >> 16) & 255;
		const green = (code >> 8) & 255;
		const blue = code & 255;
		return `${base + 8};2;${red};${green};${blue}`;
	}

	if (!palette) return undefined;

	// The 16 ANSI colors have their own codes; 90-97 and 100-107 are the bright ones.
	if (code < 8) return `${base + code}`;
	if (code < 16) return `${base + 60 + code - 8}`;

	return `${base + 8};5;${code}`;
}

function cellStyle(cell: IBufferCell): string {
	// Fast path: plain unstyled cells (most of every terminal frame) allocate nothing.
	if (cell.isAttributeDefault() && cell.isFgDefault() && cell.isBgDefault()) {
		return "";
	}

	let out = "";
	const add = (code: string | undefined) => {
		if (code) out = out ? `${out};${code}` : code;
	};

	if (cell.isBold()) add("1");
	if (cell.isDim()) add("2");
	if (cell.isItalic()) add("3");
	if (cell.isUnderline()) add("4");
	if (cell.isInverse()) add("7");
	if (cell.isInvisible()) add("8");
	if (cell.isStrikethrough()) add("9");
	if (!cell.isFgDefault()) {
		add(color(cell.getFgColor(), cell.isFgRGB(), cell.isFgPalette(), 30));
	}
	if (!cell.isBgDefault()) {
		add(color(cell.getBgColor(), cell.isBgRGB(), cell.isBgPalette(), 40));
	}
	return out;
}

/** One row of an app's virtual screen as SGR text, `width` columns wide. */
export function renderScreenRow(
	line: IBufferLine | undefined,
	width: number,
	cell: IBufferCell,
): string {
	if (!line) return " ".repeat(width);

	let out = "";
	let style = "";
	let used = 0;

	for (let x = 0; x < line.length && used < width; x++) {
		const current = line.getCell(x, cell);
		if (!current) break;

		// The second half of a wide character.
		const cellWidth = current.getWidth();
		if (cellWidth === 0) continue;
		if (used + cellWidth > width) break;

		const next = cellStyle(current);
		if (next !== style) {
			out += `\u001b[0${next ? `;${next}` : ""}m`;
			style = next;
		}

		out += current.getChars() || " ";
		used += cellWidth;
	}

	return `${out}\u001b[0m${" ".repeat(width - used)}`;
}

/** An app's row: its state, or `off`, an app the run left out and has not started. */
type SidebarState = AppState | "off";

const GLYPH: Record<SidebarState, string> = {
	starting: pc.yellow("◌"),
	ready: pc.green("●"),
	stopped: pc.dim("○"),
	failed: pc.red("✗"),
	off: pc.dim("·"),
};

export interface SidebarEntry {
	name: string;
	state?: SidebarState;
	/** "exit 1", "stopped", "idle", "running", "ok", "off". */
	detail?: string;
	unread: boolean;
	kind: "app" | "task";
}

type SidebarItem =
	| { kind: "divider" }
	| { kind: "entry"; selectIndex: number; entry: SidebarEntry };

/** Pinned status box shown at the bottom of the sidebar (e.g. connected to an existing run). */
export interface SidebarNotice {
	readonly tone: "connected" | "disconnected";
	readonly title: string;
	readonly lines: readonly string[];
	readonly action: { readonly key: string; readonly label: string };
}

interface SidebarLayout {
	readonly rows: string[];
	readonly nextOffset: number;
	/** Map a 0-based pane row (terminal row - 3) to a selection index, or undefined on dividers/blanks/notice. */
	hitAt(paneRow: number): number | undefined;
	/** Whether a 0-based pane row hits the pinned sidebar notice's action row. */
	hitAction(paneRow: number): boolean;
}

/**
 * The notice's box in at most `maxHeight` rows: whole, without its lines, or
 * not at all. Its action is always the row above the bottom border.
 */
function renderSidebarNotice(
	notice: SidebarNotice,
	width: number,
	maxHeight: number,
): string[] {
	if (width < 12) return [];

	const margin = width >= 16 ? " " : "";
	const innerWidth = width - margin.length * 2 - 2;
	const pad = innerWidth >= 6 ? " " : "";
	const contentWidth = Math.max(1, innerWidth - pad.length * 2);
	const border = notice.tone === "connected" ? pc.cyan : pc.yellow;
	const glyph = border(notice.tone === "connected" ? "●" : "○");

	const rule = (left: string, right: string) => {
		const line = border(`${left}${"─".repeat(innerWidth)}${right}`);
		return fit(`${margin}${line}${margin}`, width);
	};
	const boxRow = (content: string) => {
		const side = border("│");
		const inner = `${pad}${fit(content, contentWidth)}${pad}`;
		return fit(`${margin}${side}${inner}${side}${margin}`, width);
	};
	const top = [rule("┌", "┐"), boxRow(`${glyph} ${pc.bold(notice.title)}`)];
	const { key, label } = notice.action;
	const bottom = [
		boxRow(`${border(pc.bold(`[${key}]`))} ${pc.bold(label)}`),
		rule("└", "┘"),
	];

	const lines = notice.lines.map((line) => boxRow(pc.dim(line)));
	const whole = [...top, ...lines, rule("├", "┤"), ...bottom];
	if (whole.length <= maxHeight) return whole;

	const compact = [...top, ...bottom];
	return compact.length <= maxHeight ? compact : [];
}

/** A selectable item per entry, and a divider between the apps and the tasks after them. */
function buildSidebarItems(entries: readonly SidebarEntry[]): SidebarItem[] {
	const items = entries.map((entry, index): SidebarItem => ({
		kind: "entry",
		selectIndex: index + 1,
		entry,
	}));
	const firstTask = entries.findIndex((entry) => entry.kind === "task");
	if (firstTask > 0) items.splice(firstTask, 0, { kind: "divider" });
	return items;
}

function sidebarRow(text: string, active: boolean, width: number): string {
	return active ? `\u001b[7m${fit(text, width)}` : fit(text, width);
}

function renderSidebarEntry(
	entry: SidebarEntry,
	active: boolean,
	width: number,
): string {
	const state = entry.state ?? "starting";
	const rawLabel = entry.detail ?? state;
	const mark = entry.unread ? pc.red("!") : " ";
	// ` <glyph> `, a space and `!` take 5 columns; the name keeps at least half
	// the rest, so a long failure detail never crushes it to `…` or clips `!`.
	const minNameCols = Math.min(
		Bun.stringWidth(entry.name),
		Math.max(4, Math.floor((width - 5) / 2)),
	);
	const label = truncate(rawLabel, Math.max(0, width - 5 - minNameCols));
	const right = `${pc.dim(label)}${mark}`;
	const rightWidth = Bun.stringWidth(right);
	const displayName = truncate(entry.name, Math.max(1, width - 4 - rightWidth));
	let name = colorizeName(displayName);
	if (active) name = displayName;
	else if (state === "off") name = pc.dim(displayName);
	const left = ` ${GLYPH[state]} ${name}`;
	const gap = Math.max(1, width - Bun.stringWidth(left) - rightWidth);
	return sidebarRow(`${left}${" ".repeat(gap)}${right}`, active, width);
}

/**
 * Compute the sidebar's rendered rows, updated scroll offset, and row hit-testing
 * from one layout pass so mouse clicks never drift from scrolled or grouped rows.
 */
export function layoutSidebar(
	entries: readonly SidebarEntry[],
	selected: number,
	width: number,
	height: number,
	scrollOffset: number,
	notice?: SidebarNotice,
): SidebarLayout {
	// Always keep Overview, the top rule and at least one list row above any pinned box.
	const box = notice ? renderSidebarNotice(notice, width, height - 3) : [];
	const items = buildSidebarItems(entries);
	const listHeight = Math.max(0, height - 2 - box.length);
	const lastPage = Math.max(0, items.length - listHeight);

	// With more items below and room for it, the last row is reserved for `▼`
	// so it never overwrites an app's label or `!` badge.
	const slotsAt = (candidate: number): number =>
		candidate >= lastPage || listHeight < 2 ? listHeight : listHeight - 1;

	let offset = selected === 0 ? 0 : clamp(scrollOffset, 0, lastPage);
	if (selected > 0 && listHeight > 0) {
		const index = items.findIndex(
			(item) => item.kind === "entry" && item.selectIndex === selected,
		);
		if (index < offset) {
			// With the "Tasks" divider above the first task, when both fit.
			const underDivider = items[index - 1]?.kind === "divider";
			offset = underDivider && slotsAt(index - 1) > 1 ? index - 1 : index;
		} else if (index >= offset + slotsAt(offset)) {
			// The final page is anchored at the bottom so `▼` disappears.
			offset = index >= lastPage ? lastPage : index - slotsAt(index) + 1;
		}
	}

	const visible = items.slice(offset, offset + slotsAt(offset));
	const hasBelow = offset + visible.length < items.length;
	const ruleWith = (arrow: string) =>
		`${pc.dim("─".repeat(Math.max(0, width - 2)))}${pc.yellow(arrow)} `;

	const rows = [
		sidebarRow(
			` ${selected === 0 ? "▶" : " "} Overview`,
			selected === 0,
			width,
		),
		offset > 0 ? ruleWith("▲") : pc.dim("─".repeat(width)),
		...visible.map((item) =>
			item.kind === "divider"
				? fit(pc.dim("─ Tasks ".padEnd(width, "─")), width)
				: renderSidebarEntry(item.entry, selected === item.selectIndex, width),
		),
	];
	if (hasBelow && listHeight >= 2) rows.push(ruleWith("▼"));

	const listRows = Math.max(0, height - box.length);
	while (rows.length < listRows) rows.push(" ".repeat(width));
	rows.length = listRows;
	if (hasBelow && listHeight < 2 && listRows > 0) {
		// No row to spare for it: over the end of the last one.
		const last = Bun.sliceAnsi(rows[listRows - 1], 0, Math.max(0, width - 2));
		rows[listRows - 1] = fit(`${last} ${pc.yellow("▼")}`, width);
	}

	return {
		rows: [...rows, ...box],
		nextOffset: offset,
		hitAt: (paneRow) => {
			if (paneRow === 0) return 0;
			const item = visible[paneRow - 2];
			return item?.kind === "entry" ? item.selectIndex : undefined;
		},
		hitAction: (paneRow) => box.length > 0 && paneRow === height - 2,
	};
}

/** An Overview row as plain text, uncut: what a selection of it copies. */
export function overviewPlainLine(line: OutputLine, nameWidth: number): string {
	return `${line.time.toTimeString().slice(0, 8)} ${line.app.padEnd(nameWidth)}  ${line.text}`;
}

// A box's border and padding: what an app's wrapper keeps clear of the edge.
const ROW_START = /^[\s│┃|]*/;
const ROW_END = /[\s│┃|]*$/;
const EDGE_INSET = 3;
// Longer first words are counted as this long: a long word after a line that
// ends short of the edge is more often a new line (a timestamp, a path) than
// a wrap, and a line break kept is safer than two lines merged.
const MAX_WORD = 12;

/**
 * How an app row continues on the next one, if the app wrapped it there
 * itself: Ink and other wrappers break with real newlines, which the terminal
 * cannot tell from the app's own. A greedy wrapper breaks only when the next
 * word does not fit, so a row continues when its text, a space and the next
 * row's first word would not fit the pane (less a border and padding). A word
 * wider than a row, like a URL, was cut and continues without the space. The
 * terminal cannot say which apps wrap themselves, so this is a heuristic: a
 * line that really ends near the edge can still be joined to the next.
 */
export function wrapJoint(
	row: string,
	next: string,
	cols: number,
): "" | " " | undefined {
	const text = row.replace(ROW_END, "");
	const lastWord = /\S*$/.exec(text)?.[0] ?? "";
	const firstWord = /^\S*/.exec(next.replace(ROW_START, ""))?.[0] ?? "";
	if (!lastWord || !firstWord) return undefined;

	const edge = cols - EDGE_INSET;
	const word = Math.min(Bun.stringWidth(firstWord), MAX_WORD);
	const nextWordFits = Bun.stringWidth(text) + 1 + word <= edge;
	if (nextWordFits) return undefined;

	return Bun.stringWidth(lastWord + firstWord) > edge ? "" : " ";
}

/** `row` and `next` as one line, joined by `joint` (see `wrapJoint`). */
export function joinRows(row: string, joint: string, next: string): string {
	return row.replace(ROW_END, "") + joint + next.replace(ROW_START, "");
}

/**
 * A rendered row with columns `[from, to)` in reverse video (the selection).
 * The row keeps its own styles, concealed text included; reverse is laid
 * over them, and set again after every style change inside the selection.
 */
export function highlightColumns(
	row: string,
	from: number,
	to: number,
	width: number,
): string {
	const selected = Bun.sliceAnsi(row, from, to).replace(
		// biome-ignore lint/suspicious/noControlCharactersInRegex: SGR sequences
		/\u001b\[[0-9;]*m/g,
		"$&\u001b[7m",
	);
	const before = Bun.sliceAnsi(row, 0, from);
	const after = Bun.sliceAnsi(row, to);

	return fit(`${before}\u001b[7m${selected}\u001b[27m${after}`, width);
}

/** Every case-insensitive match of `query` in a rendered row, black on yellow, width kept exact. */
export function highlightMatches(
	row: string,
	query: string,
	width: number,
): string {
	if (!query) return row;
	const plain = Bun.stripANSI(row);
	const lowerPlain = plain.toLowerCase();
	const lowerQuery = query.toLowerCase();
	if (!lowerPlain.includes(lowerQuery)) return row;

	const spans: Array<[number, number]> = [];
	let pos = 0;
	while (pos <= lowerPlain.length - lowerQuery.length) {
		const idx = lowerPlain.indexOf(lowerQuery, pos);
		if (idx < 0) break;
		const startCol = Bun.stringWidth(plain.slice(0, idx));
		const endCol =
			startCol + Bun.stringWidth(plain.slice(idx, idx + query.length));
		if (endCol > startCol) spans.push([startCol, endCol]);
		pos = idx + Math.max(1, lowerQuery.length);
	}
	if (spans.length === 0) return row;

	let out = "";
	let cursor = 0;
	for (const [start, end] of spans) {
		if (start > cursor) out += Bun.sliceAnsi(row, cursor, start);
		// Preserve inner SGR attributes (especially SGR 8 concealed text) while
		// overriding foreground/background to yellow-bg/black-fg.
		const matchStyled = Bun.sliceAnsi(row, start, end).replace(
			// biome-ignore lint/suspicious/noControlCharactersInRegex: SGR sequences
			/\u001b\[[0-9;]*m/g,
			"$&\u001b[43;30m",
		);
		out += `\u001b[43;30m${matchStyled}\u001b[49;39m`;
		cursor = end;
	}
	if (cursor < width) out += Bun.sliceAnsi(row, cursor, width);
	return fit(out, width);
}

/**
 * Split the body into rows, keeping display columns relative to the whole
 * line for selection. A narrow pane may have room only for the prefix on
 * the first row.
 */
function wrapTextSegments(
	plainText: string,
	prefixWidth: number,
	firstCols: number,
	contCols: number,
	limit: number,
) {
	const chunks: Array<{ text: string; start: number; end: number }> = [];
	let offset = 0;
	let start = 0;
	let end = prefixWidth;
	let budget = firstCols;

	// Printable ASCII uses one cell per character. Jump directly to the
	// visible continuations of a long line, preserving the last partial row.
	const capacity = firstCols + (limit - 1) * contCols;
	if (plainText.length > capacity && !/[^\x20-\x7e]/.test(plainText)) {
		const hidden = Math.ceil((plainText.length - capacity) / contCols);
		offset = firstCols + (hidden - 1) * contCols;
		start = prefixWidth + offset;
		end = start;
		budget = contCols;
	}

	do {
		const rest = plainText.slice(offset);
		let text = rest;
		if (budget === 0) {
			text = "";
		} else {
			// `plainText` has no ANSI sequences, so `Bun.sliceAnsi` stops after
			// `budget` columns in O(budget) instead of measuring the full tail.
			const slice = Bun.sliceAnsi(rest, 0, budget);
			// A wide character can be wider than the pane. Always advance.
			text =
				slice.length < rest.length
					? rest.slice(0, Math.max(1, slice.length))
					: rest;
		}
		end += Bun.stringWidth(text);
		chunks.push({ text, start, end });
		offset += text.length;
		start = end;
		budget = contCols;
	} while (offset < plainText.length);
	return chunks;
}

function overviewPrefix(line: OutputLine, nameWidth: number): string {
	const time = pc.dim(line.time.toTimeString().slice(0, 8));
	const namePad = " ".repeat(Math.max(0, nameWidth - line.app.length));
	return `${time} ${colorizeName(line.app)}${namePad}  `;
}

function styleOverviewText(line: OutputLine, text: string): string {
	return typedSwitch(line.level ?? "output", {
		error: () => pc.red(text),
		warn: () => pc.yellow(text),
		output: () => (line.event ? pc.dim(text) : text),
	});
}

/**
 * What one drawn row shows of its content, for selecting text in it: an
 * Overview line, whole or one wrap of it, or a row of an app's buffer.
 */
export interface RowMap {
	readonly lineIndex: number;
	/** First display column shown, within the whole line (`overviewPlainLine` for the Overview). */
	readonly plainStart: number;
	/** End display column (exclusive) within the whole line. */
	readonly plainEnd: number;
	/** Visual column where `plainStart` starts (0 on line's first row, `indentCols` on continuations). */
	readonly visualIndent: number;
}

/** A row showing content line `lineIndex` from its start, cut at the pane's edge. */
export function wholeRow(lineIndex: number): RowMap {
	return {
		lineIndex,
		plainStart: 0,
		plainEnd: Number.MAX_SAFE_INTEGER,
		visualIndent: 0,
	};
}

interface OverviewLayout {
	readonly rows: string[];
	readonly rowMap: readonly (RowMap | undefined)[];
}

interface OverviewRenderOptions {
	width: number;
	height: number;
	scroll: number;
	nameWidth: number;
	wrap: boolean;
	/** The search text to highlight; "" for none. */
	query: string;
}

/**
 * Compute Overview rows together with each row's mapping back to `lines` and
 * plain column spans so drag-selection stays exact with line wrapping on or off.
 */
export function layoutOverview(
	lines: readonly OutputLine[],
	options: OverviewRenderOptions,
): OverviewLayout {
	const end = Math.max(0, lines.length - options.scroll);
	const highlight = (row: string) =>
		highlightMatches(row, options.query, options.width);
	/** The newest line sits on the pane's last row, blank rows above the oldest. */
	const atBottom = (rows: string[], rowMap: RowMap[]): OverviewLayout => {
		const blanks = Math.max(0, options.height - rows.length);
		return {
			rows: [...Array(blanks).fill(" ".repeat(options.width)), ...rows],
			rowMap: [...Array(blanks).fill(undefined), ...rowMap],
		};
	};

	if (!options.wrap) {
		const first = Math.max(0, end - options.height);
		const visible = lines.slice(first, end);
		const rows = visible.map((line) => {
			const prefix = overviewPrefix(line, options.nameWidth);
			const text = styleOverviewText(line, line.text);
			return highlight(fit(prefix + text, options.width));
		});
		return atBottom(
			rows,
			visible.map((_, i) => wholeRow(first + i)),
		);
	}

	// Walk backwards from `end - 1` wrapping only enough logical lines to fill `height` rows.
	const prefixWidth = 8 + 1 + options.nameWidth + 2;
	const indentCols = options.width > prefixWidth + 12 ? prefixWidth : 2;
	const firstBodyCols = Math.max(0, options.width - prefixWidth);
	const contBodyCols = Math.max(1, options.width - indentCols);
	const indent = " ".repeat(indentCols);

	const collectedRows: string[] = [];
	const collectedMap: RowMap[] = [];
	for (let i = end - 1; i >= 0 && collectedRows.length < options.height; i--) {
		const line = lines[i];
		const remaining = options.height - collectedRows.length;
		const segments = wrapTextSegments(
			Bun.stripANSI(line.text),
			prefixWidth,
			firstBodyCols,
			contBodyCols,
			remaining,
		);
		const firstVisible = Math.max(0, segments.length - remaining);
		for (let r = segments.length - 1; r >= firstVisible; r--) {
			const { text, start, end } = segments[r];
			const lead =
				start === 0 ? overviewPrefix(line, options.nameWidth) : indent;
			const row = fit(lead + styleOverviewText(line, text), options.width);
			collectedRows.push(highlight(row));
			collectedMap.push({
				lineIndex: i,
				plainStart: start,
				plainEnd: end,
				visualIndent: start === 0 ? 0 : indentCols,
			});
		}
	}

	return atBottom(collectedRows.reverse(), collectedMap.reverse());
}

/** A pane of pre-styled lines from line `scroll` on: the info overlay, or a list that starts at its top. */
export function renderInfo(
	lines: readonly string[],
	width: number,
	height: number,
	scroll: number,
): string[] {
	const maxScroll = Math.max(0, lines.length - height);
	const start = clamp(scroll, 0, maxScroll);
	const visible = lines.slice(start, start + height);
	const rows = visible.map((line) => fit(line, width));
	while (rows.length < height) rows.push(" ".repeat(width));
	return rows;
}

/** The rule under the header, crossing the sidebar's `│` when there is a sidebar. */
export function renderHeaderRule(side: number, cols: number): string {
	if (side === 0) return pc.dim("─".repeat(cols));
	const main = Math.max(0, cols - side - 1);
	return pc.dim(`${"─".repeat(side)}┼${"─".repeat(main)}`);
}

/** Key hints, built-in first, then apps' declared actions by app. */
export function renderFooter(
	hints: readonly string[],
	actions: readonly { app: string; key: string; label: string }[],
	width: number,
): string {
	const byApp = new Map<string, string[]>();
	for (const action of actions) {
		const list = byApp.get(action.app) ?? [];
		list.push(`${pc.bold(action.key)} ${action.label}`);
		byApp.set(action.app, list);
	}

	const declared = [...byApp].map(
		([app, list]) => `${colorizeName(app)}: ${list.join(pc.dim(" · "))}`,
	);
	const text = [hints.join(pc.dim(" · ")), ...declared].join(pc.dim(" │ "));
	return fit(` ${text}`, width);
}
