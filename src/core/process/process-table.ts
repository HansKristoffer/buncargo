import { readFileSync } from "node:fs";
import { connectProcessEnv } from "../child-env";
import { sharedRead } from "../read-scope";
import {
	childrenByParent,
	linuxChildPids,
	walkDescendants,
} from "./process-walk";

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
async function readProcessTable(): Promise<ProcessRow[] | undefined> {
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
	const byParent = childrenByParent(table);
	return walkDescendants(
		pid,
		(parent) => byParent.get(parent) ?? [],
		(row) => row.pid,
	);
}

/** `VmRSS:\t  921600 kB` from `/proc/<pid>/status`, in KiB; 0 when absent (a zombie). */
export function parseStatusRssKb(status: string): number {
	const kb = /^VmRSS:\s*(\d+)\s*kB/m.exec(status)?.[1];
	return kb === undefined ? 0 : Number(kb);
}

/** One process's row from `/proc`, or undefined once it has exited. */
function linuxProcessRow(pid: number, ppid: number): ProcessRow | undefined {
	try {
		const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
		const status = readFileSync(`/proc/${pid}/status`, "utf8");
		return {
			pid,
			ppid,
			rssKb: parseStatusRssKb(status),
			command: cmdline.split("\0").filter(Boolean).join(" "),
		};
	} catch {
		return undefined;
	}
}

/**
 * The rows below `pid` from Linux `/proc`, reading only that tree; undefined
 * where `/proc` cannot list children (macOS, an older kernel).
 */
function linuxDescendantRows(pid: number): ProcessRow[] | undefined {
	let complete = true;
	const childrenOf = (parent: number) => {
		const children = linuxChildPids(parent);
		if (children === undefined) complete = false;
		return (children ?? []).map((child) => ({ pid: child, ppid: parent }));
	};
	const links = walkDescendants(pid, childrenOf, (link) => link.pid);
	if (!complete) return undefined;
	return links.flatMap((link) => linuxProcessRow(link.pid, link.ppid) ?? []);
}

/**
 * Every process below `pid`: on Linux from `/proc`, for that tree only;
 * elsewhere from one `ps` of the machine, read once per doctor run.
 * Undefined when neither can be read (Windows).
 */
export async function readDescendantRows(
	pid: number,
): Promise<ProcessRow[] | undefined> {
	const fromProc = linuxDescendantRows(pid);
	if (fromProc) return fromProc;

	const table = await sharedRead("process-table", readProcessTable);
	return table && descendantRows(table, pid);
}
