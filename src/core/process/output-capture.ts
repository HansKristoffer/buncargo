import type { CaptureConfig } from "../../types";

/**
 * Picking values out of an app's output as it streams.
 *
 * TUIs like Shopify CLI draw with colour codes and box-drawing characters, and
 * a value can straddle two chunks, so the scanner strips both and matches
 * complete lines from a tail of recent output rather than chunks on their
 * own. A value is reported when it first appears and again whenever it
 * changes (a restarted tunnel prints a new URL), never twice in a row.
 *
 * A URL wider than the terminal is wrapped onto the next row by the program
 * itself (Ink does), so rows that continue a URL are joined back onto it
 * before matching, and a URL that cannot be whole is not reported as one.
 */

/** Longest value worth waiting for across chunk boundaries. */
const TAIL_BYTES = 16 * 1024;

const ANSI =
	// CSI sequences, OSC sequences (terminated by BEL or ST), and lone escapes.
	// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
	/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
const BOX_DRAWING = /[─-╿▀-▟]/g;
/** Cursor jumps and screen erases: a redraw starts a new line there. */
const CURSOR_JUMP =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
	/\u001b\[[0-9;?]*[ABEFHJf]/g;
/** An OSC 8 hyperlink: its target, then its text. */
const HYPERLINK =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
	/\u001b\]8;[^;\u0007\u001b]*;([^\u0007\u001b]*)(?:\u0007|\u001b\\)([\s\S]*?)\u001b\]8;;(?:\u0007|\u001b\\)/g;

/**
 * Output as a person reads it: no escapes, no frame, one line per `\r`.
 *
 * A hyperlink becomes its target, not its text: a TUI's "Preview" link
 * carries the URL only in the escape, and a long URL's text is often cut off.
 */
export function stripTerminalOutput(text: string): string {
	let out = text;
	if (out.includes("\u001b")) {
		out = out
			.replace(HYPERLINK, (_, target: string, label: string) => target || label)
			.replace(CURSOR_JUMP, "\n")
			.replace(ANSI, "");
	}
	if (BOX_DRAWING.test(out)) {
		BOX_DRAWING.lastIndex = 0;
		out = out.replace(BOX_DRAWING, " ");
	}
	return out.includes("\r") ? out.replace(/\r\n?/g, "\n") : out;
}

/** A URL's origin, or undefined for anything that is not an http(s) URL. */
export function normalizeOrigin(value: string): string | undefined {
	try {
		const url = new URL(value.trim());
		return url.protocol === "https:" || url.protocol === "http:"
			? url.origin
			: undefined;
	} catch {
		return undefined;
	}
}

export interface CapturedValue {
	name: string;
	value: string;
	as: CaptureConfig["as"];
}

interface OutputCaptureScanner {
	/** Feed raw output; returns the values that appeared or changed. */
	push(chunk: string): CapturedValue[];
}

const UNCLOSED_LINK =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
	/\u001b\]8;[^;\u0007\u001b]*;[^\u0007\u001b]+(?:\u0007|\u001b\\)(?![\s\S]*\u001b\]8;;(?:\u0007|\u001b\\))/;
const UNFINISHED_ESCAPE =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
	/\u001b(?:\][^\u0007\u001b]*\u001b?|\[[0-9;?]*[ -/]*)?$/;

/** Where an escape sequence the chunk did not finish starts, or -1. */
function openEscapeAt(raw: string): number {
	if (!raw.includes("\u001b")) return -1;
	const link = raw.search(UNCLOSED_LINK);
	if (link !== -1) return link;
	return raw.search(UNFINISHED_ESCAPE);
}

/**
 * Characters a wrapped URL continues with. Narrower than RFC 3986: no
 * parentheses, quotes, commas or semicolons, which end a URL in prose far more
 * often than they continue one.
 */
const URL_CONTINUATION = /^[\w\-.~:/?#[\]@!$&*+=%]+/;
/** A new link label. Its scheme may wrap, and wider gaps can separate columns. */
const URL_LABEL = /^(?:[A-Z][A-Za-z]* )?URL(?: \([^)]+\))?:/;
/**
 * The last word and its padding. Start only at the beginning of a word
 * and end on a non-padding character. Retrying every suffix of a long
 * JSON line while looking for `://` can hold up the whole supervisor.
 */
const TRAILING_TOKEN = /(?:^|\s)(\S*[^\s|])([\s|]*)$/;
/** Leading padding of a continuation row: spaces, and `|` column separators. */
const ROW_PADDING = /^[\s|]*/;
/** A word containing a capital. Match the first one so the prefix cannot backtrack past it. */
const PROSE_WORD = /^[a-z]*[A-Z][A-Za-z]*$/;

/**
 * Tunnel domains a cut-off host can look complete inside of:
 * `https://a-b.trycloudflare` parses, and has a dot, but is not the tunnel.
 */
const TUNNEL_SUFFIXES = [
	"trycloudflare.com",
	"ngrok-free.app",
	"ngrok.app",
	"ngrok.io",
	"loca.lt",
];

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const TLD = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/i;

/**
 * Whether a URL could be whole, rather than the first row of one a terminal
 * wrapped. Its host must be `localhost`, an IP, or a dotted name ending in a
 * plausible TLD, and not end part-way through a known tunnel domain. A single
 * label is a cut more often than a host: no public URL has one.
 */
export function looksLikeCompleteUrl(value: string): boolean {
	const raw = value.trim();

	// `scheme://authority`, up to the first `/`, `?` or `#`.
	const authority = /^https?:\/\/([^/?#]*)/i.exec(raw)?.[1];
	if (authority === undefined || /[.:-]$/.test(authority)) return false;

	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return false;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return false;

	const host = url.hostname.toLowerCase();
	if (host === "localhost" || host.startsWith("[")) return true;

	// Read from the raw text: `new URL("http://127.0.0")` fills in the rest.
	const rawHost = authority.replace(/^.*@/, "").replace(/:\d*$/, "");
	if (/^[\d.]+$/.test(rawHost)) return IPV4.test(rawHost);

	const labels = host.split(".");
	const hasEmptyOrCutLabel = labels.some(
		(label) => !label || label.endsWith("-"),
	);
	if (labels.length < 2 || hasEmptyOrCutLabel) return false;
	if (!TLD.test(labels.at(-1) ?? "")) return false;

	for (const suffix of TUNNEL_SUFFIXES) {
		if (host.endsWith(`.${suffix}`)) continue;
		// Ends part-way through the suffix: `.trycloudflare`, `.trycloudflare.co`.
		for (let cut = 1; cut < suffix.length; cut++) {
			if (host.endsWith(`.${suffix.slice(0, cut)}`)) return false;
		}
	}
	return true;
}

/** Where to append `content` to the previous row if it continues a URL. */
function urlWrapPoint(previous: string, content: string): number | undefined {
	const token = URL_CONTINUATION.exec(content)?.[0];
	if (!token) return undefined;
	const last = TRAILING_TOKEN.exec(previous);
	if (!last) return undefined;

	const [, word, padding] = last;
	const end = previous.length - padding.length;
	const scheme = word.lastIndexOf("://");
	if (scheme === -1) {
		// A pipe touching a partial scheme interrupts it, as in `htt|\nps://…`.
		if (padding.startsWith("|")) return undefined;
		return /^https?:\/\/./i.test(word + token) ? end : undefined;
	}

	// A frame can touch the end of a URL, but no pipe belongs inside it.
	if (word.lastIndexOf("|") > scheme || token.includes("://")) return undefined;
	// Appending the first word of the next label can invent a plausible host.
	if (!looksLikeCompleteUrl(word))
		return URL_LABEL.test(content) ? undefined : end;

	const wholeRow = token === content.trimEnd();
	return wholeRow && !PROSE_WORD.test(token) ? end : undefined;
}

/**
 * Put back together URLs a terminal wrapped onto the next row.
 *
 * Ink (Shopify CLI's renderer) wraps to the terminal's width with hard
 * newlines, and a TUI pane is narrow, so a tunnel URL arrives as
 * `Using URL: https://a-b.trycloudfl` and, a row later, `are.com`, each padded
 * by the frame and the log's columns. A row is joined to the line above when
 * that line ends in a URL and the row starts with what can continue one: the
 * whole row when it is a single token (`are.com`), or its first token when
 * the URL above cannot be complete without it. A row wrapped inside the
 * scheme (`Using URL: htt`, then `ps://…`) is joined when the two halves
 * make `http://` or `https://`. Nothing else is touched.
 */
export function joinWrappedUrls(text: string): string {
	// Even a scheme split across two rows leaves either `:/` or `//`
	// together. Most build and request logs need no per-row inspection.
	if (!text.includes(":/") && !text.includes("//")) return text;

	const joined: string[] = [];

	for (const line of text.split("\n")) {
		const previous = joined.at(-1);
		if (previous === undefined) {
			joined.push(line);
			continue;
		}

		const content = line.replace(ROW_PADDING, "");
		const keep = urlWrapPoint(previous, content);
		if (keep === undefined) joined.push(line);
		else joined[joined.length - 1] = previous.slice(0, keep) + content;
	}

	return joined.join("\n");
}

interface Match {
	value: string;
	/** Where the whole match ends. */
	matchEnd: number;
}

function compileCaptureRegex(pattern: RegExp): RegExp {
	let flags = pattern.flags;
	if (!flags.includes("g")) flags += "g";
	if (!flags.includes("d")) flags += "d";
	return new RegExp(pattern.source, flags);
}

/**
 * A redraw can repeat the same links dozens of times in the tail. Find
 * the final match's search position without parsing each URL, then check
 * that match first. Events need no URL checks.
 */
function lastMatch(
	capture: CaptureConfig,
	global: RegExp,
	text: string,
): Match | undefined {
	if (capture.as === "event")
		return lastCompleteMatch(capture, global, text, 0);

	global.lastIndex = 0;
	let from: number | undefined;
	for (;;) {
		const start = global.lastIndex;
		if (!global.test(text)) break;
		// matchAll knows how to advance past an empty match, including in Unicode mode.
		if (global.lastIndex === start)
			return lastCompleteMatch(capture, global, text, 0);
		from = start;
	}
	if (from === undefined) return undefined;
	const last = lastCompleteMatch(capture, global, text, from);
	if (last || from === 0) return last;
	// A cut-off last URL must not hide an earlier complete one.
	return lastCompleteMatch(capture, global, text, 0);
}

/**
 * A URL that ends the newest complete line may continue on a row that has
 * not arrived yet; while it cannot be complete it waits for that row rather
 * than being reported cut off. A public URL is only ever taken whole: a cut
 * one would render files and restart apps with a host that does not exist.
 */
function lastCompleteMatch(
	capture: CaptureConfig,
	global: RegExp,
	text: string,
	from: number,
): Match | undefined {
	global.lastIndex = from;
	let found: Match | undefined;

	for (const match of text.matchAll(global)) {
		const group = match[1] === undefined ? 0 : 1;
		const value = match[group] ?? match[0];
		const end = match.indices?.[group]?.[1] ?? match.index + match[0].length;

		const isCutOffUrl =
			capture.as !== "event" &&
			/^https?:\/\//i.test(value.trim()) &&
			!looksLikeCompleteUrl(value);
		if (isCutOffUrl) {
			if (capture.as === "publicUrl") continue;
			if (/^[ \t|]*\n?$/.test(text.slice(end))) continue;
		}

		found = { value, matchEnd: match.index + match[0].length };
	}

	return found;
}

/**
 * Raw output as stripped, complete lines, one chunk at a time: returns the
 * lines each chunk completed, each ending in `\n` (`""` when none did).
 *
 * Only whole lines: a URL cut off mid-chunk still parses as a URL. Raw output
 * is held back while an escape is still open at the chunk's end: stripped
 * half-way, a hyperlink would lose the URL it carries, and a colour code
 * would stay in the line. So is a `\r` ending the chunk, which may be half of
 * a `\r\n`: read alone, the blank line after it would keep a wrapped URL's
 * rows apart.
 */
export function createStrippedLineFeed(
	options: {
		/**
		 * Read a `\r` ending the chunk as a line end now, as a scanner that acts
		 * on the line (a milestone, `stopAgain`) must: the app may print nothing
		 * after it. A blank line where it was half a `\r\n` costs it nothing.
		 */
		endLineAtCarriageReturn?: boolean;
	} = {},
): (chunk: string) => string {
	let partial = "";
	let held = "";

	return (chunk) => {
		const raw = `${held}${chunk}`;
		const open = openEscapeAt(raw);
		const cut =
			open === -1 && raw.endsWith("\r") && !options.endLineAtCarriageReturn
				? raw.length - 1
				: open;
		held = cut === -1 ? "" : raw.slice(cut).slice(-TAIL_BYTES);
		const text = `${partial}${stripTerminalOutput(cut === -1 ? raw : raw.slice(0, cut))}`;
		const end = text.lastIndexOf("\n") + 1;
		partial = text.slice(end).slice(-TAIL_BYTES);
		return text.slice(0, end);
	};
}

/**
 * Keep at most `maxLines` trailing lines between pushes: enough for a label on
 * one row followed by a wrapped URL arriving across subsequent chunks, without
 * re-scanning a full 16 KB history on every line.
 */
const RETAINED_TAIL_LINES = 3;

function trailingLines(text: string, maxLines: number): string {
	if (!text) return "";
	let pos = text.endsWith("\n") ? text.length - 1 : text.length;
	for (let count = 0; count < maxLines && pos > 0; count++) {
		const prevNl = text.lastIndexOf("\n", pos - 1);
		if (prevNl === -1) {
			pos = 0;
			break;
		}
		pos = prevNl;
		if (count + 1 === maxLines) pos = prevNl + 1;
	}
	const kept = text.slice(pos);
	return kept.trim() === "" ? "" : kept.slice(-TAIL_BYTES);
}

export function createOutputCaptureScanner(
	captures: Readonly<Record<string, CaptureConfig>>,
): OutputCaptureScanner {
	const compiled = Object.entries(captures).map(([name, capture]) => ({
		name,
		capture,
		regex: compileCaptureRegex(capture.pattern),
	}));
	const reported = new Map<string, string>();
	const lines = createStrippedLineFeed();
	let tail = "";

	return {
		push(chunk) {
			const added = lines(chunk);
			if (!added) return [];
			const prevNl = tail.endsWith("\n")
				? tail.lastIndexOf("\n", tail.length - 2)
				: tail.lastIndexOf("\n");
			const prefix = prevNl === -1 ? "" : tail.slice(0, prevNl + 1);
			const lastLine = prevNl === -1 ? tail : tail.slice(prevNl + 1);
			const text = `${prefix}${joinWrappedUrls(`${lastLine}${added}`)}`;
			const found: CapturedValue[] = [];
			let consumed = 0;
			for (const { name, capture, regex } of compiled) {
				const match = lastMatch(capture, regex, text);
				if (match === undefined) continue;
				const value =
					capture.as === "publicUrl"
						? normalizeOrigin(match.value)
						: match.value.trim();
				// An event fires once per occurrence; a value only when it changes,
				// which is also how a later, complete URL replaces a cut-off one.
				if (value === undefined) continue;
				if (capture.as === "event")
					consumed = Math.max(consumed, match.matchEnd);
				else if (reported.get(name) === value) continue;
				reported.set(name, value);
				found.push({ name, value, as: capture.as });
			}
			// Events are consumed, so the same line is not reported again when
			// the next chunk arrives. Only up to the event: a URL row after it
			// may still be waiting for its wrapped continuation.
			const remaining = consumed > 0 ? text.slice(consumed) : text;
			tail = trailingLines(remaining, RETAINED_TAIL_LINES);
			return found;
		},
	};
}
