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

/** Read complete records from one open file. A partial final row waits for the next read. */
export function readLogLines(
	file: string,
	previous?: LogCursor,
	options: { tailBytes?: number; tailLines?: number } = {},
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
		if (!previous && tailLines !== undefined)
			from = tailStart(fd, size, tailLines);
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
		const raw = buf.subarray(0, lastNewline).toString("utf8").split("\n");
		if (cut) raw.shift();
		const lines = raw.filter(Boolean).map((line) => {
			const space = line.indexOf(" ");
			return { time: line.slice(0, space), text: line.slice(space + 1) };
		});
		return { lines, cursor };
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
