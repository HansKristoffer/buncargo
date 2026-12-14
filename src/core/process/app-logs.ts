import {
	appendFileSync,
	closeSync,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { getProjectStateDir } from "../state-paths";
import { isProcessAlive } from "./lifecycle";

/**
 * Every app's output as plain text, per run: `.buncargo/logs/<run>/<app>.log`.
 *
 * What is left when the terminal has scrolled or the run has ended, and what
 * an agent reads (`buncargo logs shopify --errors`). Written in both output
 * modes, already stripped of escapes, and capped per file.
 */

/**
 * Runs kept per checkout; older directories are removed when a run starts,
 * unless their run is still going.
 */
const KEPT_RUNS = 10;
/** The pid of the run writing a directory, so pruning can tell it is live. */
const OWNER_FILE = "owner.pid";
/** Past this a file rotates to `<app>.log.1`, replacing the previous one. */
const MAX_FILE_BYTES = 5 * 1024 * 1024;
/** How long a write waits for company before the buffer goes to disk. */
const FLUSH_MS = 200;
/** Flush early once buffered lines reach this size so noisy bursts stay bounded in memory. */
const MAX_PENDING_BYTES = 256 * 1024;
/** Limit the search for a safe starting line. If none turns up, read the full history once. */
const MAX_CONTEXT_SEARCH = 1_000;
/** How much of a large file to sample for a filtered tail. */
const TAIL_SAMPLE_BYTES = 64 * 1024;
const LOG_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** What starts a line buncargo said about an app, rather than the app itself. */
export const LOG_EVENT_PREFIX = "[buncargo] ";

/** One line of a log file: `AppLogs.write`'s `<ISO time> <text>`. */
export interface LogFileLine {
	readonly time: string;
	readonly text: string;
}

/** A file can rotate and grow past its old size between two reads. */
export interface LogCursor {
	ino: number;
	offset: number;
}

/** Find the newline before the last `count` complete records, skipping a partial final line. */
function tailStart(fd: number, size: number, count: number): number {
	const block = Buffer.allocUnsafe(Math.min(size, 64 * 1024));
	let end = size;
	while (end > 0) {
		const start = Math.max(0, end - block.length);
		const bytes = readSync(fd, block, 0, end - start, start);
		if (bytes !== end - start) return 0;
		for (let i = bytes - 1; i >= 0; i--) {
			if (block[i] !== 0x0a) continue;
			if (count === 0) return start + i + 1;
			count--;
		}
		end = start;
	}
	return 0;
}

/**
 * Skip the old prefix without decoding every line. ISO timestamps are ASCII,
 * so the first differing byte decides. The clock can move backwards: callers
 * still test every timestamp from the first possible match on.
 */
function sinceStart(complete: Buffer, since: string, inclusive = true): number {
	const cutoff = Buffer.from(since);
	let start = 0;
	while (start < complete.length) {
		let i = 0;
		while (i < cutoff.length && complete[start + i] === cutoff[i]) i++;
		const next = complete[start + i];
		if (i === cutoff.length) {
			// A longer, malformed timestamp isn't a tie.
			if (inclusive || next !== 0x20) break;
		} else {
			if (next > cutoff[i]) break;
			// The final tail uses localeCompare. A digit below another digit
			// sorts earlier, but punctuation in a damaged time may not.
			const orderedDigits = next >= 0x30 && cutoff[i] <= 0x39;
			if (!orderedDigits) break;
		}
		// The buffer ends with a newline, including when every row is old.
		start = complete.indexOf(0x0a, start) + 1;
	}
	return start;
}

function parseLogLine(line: string): LogFileLine {
	const space = line.indexOf(" ");
	return { time: line.slice(0, space), text: line.slice(space + 1) };
}

function parseLogLines(complete: Buffer, start: number): LogFileLine[] {
	const raw = complete.toString("utf8", start, complete.length - 1);
	return raw.split("\n").filter(Boolean).map(parseLogLine);
}

/** A stateful filter can ask for earlier rows, newest first, until it can safely start. */
export type LogContextStart = (
	previous: Iterable<{ offset: number; text: string }>,
) => number;

interface LogReadOptions {
	tailBytes?: number;
	tailLines?: number;
	/** Initial lower bound from --since or the merged tail of earlier apps. */
	since?: string;
	context?: {
		start: LogContextStart;
		createFilter: () => (text: string) => boolean;
		follow: boolean;
	};
}

function* precedingLines(complete: Buffer, before: number) {
	for (let i = 0; before > 0 && i < MAX_CONTEXT_SEARCH; i++) {
		const end = before - 1;
		const offset = end === 0 ? 0 : complete.lastIndexOf(0x0a, end - 1) + 1;
		if (offset < end) {
			const { text } = parseLogLine(complete.toString("utf8", offset, end));
			yield { offset, text };
		}
		before = offset;
	}
}

/**
 * An app with N matches near the end cannot contribute an older row to the
 * merged tail. Prove that with a fresh filter so probing never changes the
 * caller's follow state. A newer timestamp can still occur earlier in the file.
 */
function filteredStart(complete: Buffer, options: LogReadOptions): number {
	const { since, tailLines, context } = options;
	const first =
		since === undefined || !LOG_TIMESTAMP.test(since)
			? 0
			: sinceStart(complete, since);
	if (first === complete.length && !context?.follow) return first;

	const replay = (offset: number) =>
		context && offset > 0
			? context.start(precedingLines(complete, offset))
			: offset;
	if (tailLines === undefined || complete.length - first <= TAIL_SAMPLE_BYTES)
		return replay(first);

	const cut = complete.indexOf(0x0a, complete.length - TAIL_SAMPLE_BYTES) + 1;
	if (cut === complete.length) return replay(first);
	const sample = replay(cut);
	if (sample <= first) return replay(first);

	const rows = parseLogLines(complete, sample);
	const matches = context?.createFilter();
	const hits = matches ? rows.filter((row) => matches(row.text)) : rows;
	if (hits.length < tailLines) return replay(first);

	// If any of these rows are too old for --since, so is everything
	// we skip. Equal times in the prefix lose ties to these later rows.
	const last = hits.slice(-tailLines);
	if (last.some((row) => !LOG_TIMESTAMP.test(row.time))) return replay(first);
	const floor = last.reduce((a, b) => (a.time < b.time ? a : b)).time;
	const prefix = complete.subarray(first, sample);
	const earlier = first + sinceStart(prefix, floor, false);
	return earlier === sample ? sample : replay(earlier);
}

/** Read complete records from one open file. A partial final row waits for the next read. */
export function readLogLines(
	file: string,
	previous?: LogCursor,
	options: LogReadOptions = {},
): { lines: LogFileLine[]; cursor: LogCursor } {
	const fd = openSync(file, "r");
	try {
		const { size, ino } = fstatSync(fd);
		const { tailBytes, tailLines } = options;
		let from =
			previous?.ino === ino && previous.offset <= size ? previous.offset : 0;
		const cut = !previous && tailBytes !== undefined && size > tailBytes;
		// Include the preceding byte so an exact line boundary keeps its whole row.
		if (cut) from = size - tailBytes - 1;
		const filtered =
			options.since !== undefined || options.context !== undefined;
		const plainTail = !previous && !filtered && tailLines !== undefined;
		if (plainTail) from = tailStart(fd, size, tailLines);
		const cursor = { ino, offset: from };
		if (size === from) return { lines: [], cursor };

		const buf = Buffer.allocUnsafe(size - from);
		let bytesRead = 0;
		while (bytesRead < buf.length) {
			const n = readSync(
				fd,
				buf,
				bytesRead,
				buf.length - bytesRead,
				from + bytesRead,
			);
			if (n === 0) break;
			bytesRead += n;
		}

		const lastNewline = buf.subarray(0, bytesRead).lastIndexOf(0x0a);
		if (lastNewline < 0) return { lines: [], cursor };
		cursor.offset = from + lastNewline + 1;
		// Exclude a cut row before looking for the time boundary.
		const fromLine = cut ? buf.indexOf(0x0a) + 1 : 0;
		const complete = buf.subarray(fromLine, lastNewline + 1);
		if (complete.length === 0) return { lines: [], cursor };

		const start = !previous && filtered ? filteredStart(complete, options) : 0;
		if (start === complete.length) return { lines: [], cursor };
		return { lines: parseLogLines(complete, start), cursor };
	} finally {
		closeSync(fd);
	}
}

export function logsRoot(root: string): string {
	return join(getProjectStateDir(root), "logs");
}

/**
 * Where a detached run's own output goes, one log per run by its pid so no
 * run renames over a log another run still writes; app output is in its run
 * directory.
 */
export function detachedLogPath(root: string, pid: number): string {
	return join(logsRoot(root), `detached-${pid}.log`);
}

/**
 * The log `dev --detach` (pid `parentPid`) opens before its run has a pid,
 * renamed to {@link detachedLogPath} once the run is spawned. Pruned once
 * that parent is dead: one that died between the spawn and the rename leaves
 * it as its run's output, which then goes unlinked after a quiet minute.
 */
export function detachedStartingLogPath(
	root: string,
	parentPid: number,
): string {
	return join(logsRoot(root), `detached-starting-${parentPid}.log`);
}

/**
 * One per background run, by its pid: a second `dev --detach` in the same
 * checkout must neither delete nor overwrite the report the first run is
 * still writing.
 */
export function detachedReportPath(root: string, pid: number): string {
	return join(logsRoot(root), `detached-report-${pid}.json`);
}

/** The detached files, each with the pid whose liveness keeps it. */
const DETACHED_FILES = [
	/^detached-report-(\d+)\.json$/,
	/^detached-(\d+)\.log$/,
	// Left by a `dev --detach` that died before its run started.
	/^detached-starting-(\d+)\.log$/,
];
const RUN_LOG_FILE = /^detached-(\d+)\.log$/;

/**
 * How long a run's report and log outlive the run: its parent reads both
 * on each change and only after the run has exited.
 */
const DETACHED_FILE_GRACE_MS = 60_000;

function modifiedAt(path: string): number | undefined {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return undefined;
	}
}

function detachedFilePid(name: string): number | undefined {
	for (const pattern of DETACHED_FILES) {
		const pid = Number(pattern.exec(name)?.[1]);
		if (pid > 0) return pid;
	}
	return undefined;
}

/**
 * Drop the detached files of runs that exited over a minute ago (`now`):
 * their parents have read them. The newest ended run's log stays, for a look
 * at why the run before this one ended. A pid that is alive keeps its files,
 * even when it is reused. Every run start prunes, attached or detached, as it
 * prunes run directories.
 */
export function pruneDetachedFiles(root: string, now: number): void {
	let names: string[] = [];
	try {
		names = readdirSync(logsRoot(root));
	} catch {
		return;
	}

	const ended = names.flatMap((name) => {
		const pid = detachedFilePid(name);
		const candidate = pid !== undefined && !isProcessAlive(pid);
		const path = join(logsRoot(root), name);
		const modified = candidate ? modifiedAt(path) : undefined;
		return modified === undefined ? [] : [{ name, path, modified }];
	});

	const previousLog = ended
		.filter((file) => RUN_LOG_FILE.test(file.name))
		.sort((a, b) => b.modified - a.modified)[0];

	for (const file of ended) {
		const recent = now - file.modified < DETACHED_FILE_GRACE_MS;
		if (recent || file === previousLog) continue;
		try {
			rmSync(file.path, { force: true });
		} catch {
			// Best effort: a file this user cannot remove must not cost the
			// run its app logs, whose constructor prunes.
		}
	}
}

/** Run directories, oldest first: names start with their start time. */
export function listRunLogDirs(root: string): string[] {
	const dir = logsRoot(root);
	if (!existsSync(dir)) return [];

	return readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => join(dir, entry.name))
		.sort();
}

/** What a run directory's name ends with for its session. */
function sessionTag(sessionId: string): string {
	return sessionId.slice(0, 8);
}

function runDirName(sessionId: string, now: Date): string {
	// Milliseconds kept: two runs in one second must still sort by start.
	const stamp = now.toISOString().replace(/[-:.]/g, "");
	return `${stamp}-${sessionTag(sessionId)}`;
}

/** Whether `dir` is a directory of the run with this session id. */
export function isSessionLogDir(dir: string, sessionId: string): boolean {
	return basename(dir).endsWith(`-${sessionTag(sessionId)}`);
}

function ownerAlive(dir: string): boolean {
	try {
		const pid = Number(readFileSync(join(dir, OWNER_FILE), "utf8"));
		return pid > 0 && isProcessAlive(pid);
	} catch {
		return false;
	}
}

export class AppLogs {
	readonly dir: string;
	private pending = new Map<string, string[]>();
	private pendingBytes = 0;
	private sizes = new Map<string, number>();
	private timer?: ReturnType<typeof setTimeout>;

	constructor(root: string, sessionId: string, now = new Date()) {
		this.dir = join(logsRoot(root), runDirName(sessionId, now));
		mkdirSync(this.dir, { recursive: true });
		writeFileSync(join(this.dir, OWNER_FILE), String(process.pid));

		// A live run's directory stays: its next flush would fail silently.
		for (const old of listRunLogDirs(root).slice(0, -KEPT_RUNS)) {
			if (!ownerAlive(old)) rmSync(old, { recursive: true, force: true });
		}
		pruneDetachedFiles(root, now.getTime());
	}

	file(app: string): string {
		return join(this.dir, `${app}.log`);
	}

	/** One plain line. Buffered briefly: a chatty app should not cost a write per line. */
	write(app: string, text: string, time = new Date()): void {
		const entry = `${time.toISOString()} ${text}\n`;
		const lines = this.pending.get(app) ?? [];
		lines.push(entry);
		this.pending.set(app, lines);
		this.pendingBytes += Buffer.byteLength(entry);

		if (this.pendingBytes >= MAX_PENDING_BYTES) {
			this.flush();
			return;
		}

		this.timer ??= setTimeout(() => this.flush(), FLUSH_MS);
		this.timer.unref?.();
	}

	flush(): void {
		clearTimeout(this.timer);
		this.timer = undefined;

		for (const [app, lines] of this.pending) {
			const file = this.file(app);
			const text = lines.join("");
			const bytes = Buffer.byteLength(text);

			try {
				let size =
					this.sizes.get(app) ?? (existsSync(file) ? statSync(file).size : 0);

				if (size + bytes > MAX_FILE_BYTES && size > 0) {
					renameSync(file, `${file}.1`);
					size = 0;
				}

				appendFileSync(file, text);
				this.sizes.set(app, size + bytes);
			} catch {
				// A log that cannot be written is lost output, never a failed run.
			}
		}

		this.pending.clear();
		this.pendingBytes = 0;
	}
}
