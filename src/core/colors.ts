import { fstatSync, statSync } from "node:fs";
import { isCI } from "./runtime-flags";

/**
 * ANSI styles for terminal output: the ones buncargo uses, with picocolors'
 * escapes and nesting. Color is never on with `NO_COLOR` or `--no-color`;
 * always with `FORCE_COLOR`, `--color` or in CI; otherwise when stdout is a
 * terminal and `TERM` is not `dumb`. Unlike picocolors, CI is `isCI()` (so
 * `CI=false` is not CI, and `GITHUB_ACTIONS` alone is), and Windows gets no
 * special case.
 *
 * Decided on the first styled string, not at import, and without touching
 * `process.stdout`: reading `process.stdout.isTTY` makes Bun build the stdout
 * stream and load `node:tty` and `node:net`, about 17 ms on every command,
 * including one that prints only JSON.
 */

let enabled: boolean | undefined;

/**
 * Whether stdout is a terminal, from its file type: a character device other
 * than `/dev/null` (which is one too). Unlike `isatty`, this needs no
 * `node:tty`.
 */
function stdoutIsTerminal(): boolean {
	try {
		const stdout = fstatSync(1);
		return (
			stdout.isCharacterDevice() && stdout.rdev !== statSync("/dev/null").rdev
		);
	} catch {
		return false;
	}
}

export function colorEnabled(): boolean {
	if (enabled !== undefined) return enabled;

	const { argv, env } = process;
	const refused = Boolean(env.NO_COLOR) || argv.includes("--no-color");
	const forced = Boolean(env.FORCE_COLOR) || argv.includes("--color");
	const terminal = stdoutIsTerminal() && env.TERM !== "dumb";
	enabled = !refused && (forced || isCI() || terminal);
	return enabled;
}

/** `open` + text + `close`, re-opening after each `close` nested inside the text. */
function style(open: string, close: string, replace = open) {
	return (input: unknown): string => {
		const text = String(input);
		if (!colorEnabled()) return text;

		let index = text.indexOf(close, open.length);
		if (index === -1) return open + text + close;

		let result = "";
		let cursor = 0;
		while (index !== -1) {
			result += text.substring(cursor, index) + replace;
			cursor = index + close.length;
			index = text.indexOf(close, cursor);
		}
		return open + result + text.substring(cursor) + close;
	};
}

export const pc = {
	bold: style("\x1b[1m", "\x1b[22m", "\x1b[22m\x1b[1m"),
	dim: style("\x1b[2m", "\x1b[22m", "\x1b[22m\x1b[2m"),
	inverse: style("\x1b[7m", "\x1b[27m"),
	red: style("\x1b[31m", "\x1b[39m"),
	green: style("\x1b[32m", "\x1b[39m"),
	yellow: style("\x1b[33m", "\x1b[39m"),
	blue: style("\x1b[34m", "\x1b[39m"),
	magenta: style("\x1b[35m", "\x1b[39m"),
	cyan: style("\x1b[36m", "\x1b[39m"),
	white: style("\x1b[37m", "\x1b[39m"),
};
