import { connectProcessEnv } from "../child-env";

/**
 * Every process with its parent, resident memory and command line, from one
 * `ps` call, for a reader that wants to know what a process tree is made of
 * (how many workers an app started, and how much memory they hold) rather
 * than only its pids (`collectProcessTree`).
 */

export interface ProcessRow {
	pid: number;
	ppid: number;
	/** Resident set size in KiB, as `ps` reports it on Linux and macOS. */
	rssKb: number;
	/** The full command line. */
	command: string;
}

/** `ps -ww -eo pid=,ppid=,rss=,args=` output, the same columns on Linux and macOS. */
export function parseProcessTable(output: string): ProcessRow[] {
	const rows: ProcessRow[] = [];
	for (const line of output.split(/\r?\n/)) {
		const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
		if (!match) continue;
		const [, pid, ppid, rss, command] = match;
		rows.push({
			pid: Number(pid),
			ppid: Number(ppid),
			rssKb: Number(rss),
			command: command ?? "",
		});
	}
	return rows;
}

/** The process table, or `undefined` when `ps` cannot be run (Windows). */
export async function readProcessTable(): Promise<ProcessRow[] | undefined> {
	if (process.platform === "win32") return undefined;
	try {
		// `-ww`: Linux `ps` cuts lines to `$COLUMNS` otherwise, and a worker's
		// command line is far longer than a terminal.
		const { COLUMNS: _columns, ...env } = connectProcessEnv();
		const child = Bun.spawn(["ps", "-ww", "-eo", "pid=,ppid=,rss=,args="], {
			stdout: "pipe",
			stderr: "ignore",
			env: { ...env, LC_ALL: "C" },
		});
		const [output, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			child.exited,
		]);
		const rows = parseProcessTable(output);
		return exitCode === 0 || rows.length > 0 ? rows : undefined;
	} catch {
		return undefined;
	}
}

/** The rows of every process below `pid` (not `pid` itself). */
export function descendantRows(
	table: readonly ProcessRow[],
	pid: number,
): ProcessRow[] {
	const byParent = new Map<number, ProcessRow[]>();
	for (const row of table) {
		const siblings = byParent.get(row.ppid);
		if (siblings) siblings.push(row);
		else byParent.set(row.ppid, [row]);
	}
	const found: ProcessRow[] = [];
	const seen = new Set([pid]);
	const stack = [pid];
	while (stack.length > 0) {
		const current = stack.pop() as number;
		for (const child of byParent.get(current) ?? []) {
			if (seen.has(child.pid)) continue;
			seen.add(child.pid);
			found.push(child);
			stack.push(child.pid);
		}
	}
	return found;
}
