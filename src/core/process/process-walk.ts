import { readdirSync, readFileSync } from "node:fs";

/**
 * Walking a process tree: the one walk `collectProcessTree` (which signals a
 * tree) and the process table (which reads what a tree is made of) share.
 * Imports nothing but `node:fs`, so `buncargo/firebase`'s config load can
 * reach the table without signal-tree's `execFileSync`.
 */

/** Every row grouped under its parent's pid. */
export function childrenByParent<T extends { pid: number; ppid: number }>(
	rows: readonly T[],
): Map<number, T[]> {
	const byParent = new Map<number, T[]>();
	for (const row of rows) {
		const siblings = byParent.get(row.ppid);
		if (siblings) siblings.push(row);
		else byParent.set(row.ppid, [row]);
	}
	return byParent;
}

/**
 * Everything below `root` (not `root` itself), depth first, each process once
 * however its parent links loop.
 */
export function walkDescendants<T>(
	root: number,
	childrenOf: (pid: number) => readonly T[],
	pidOf: (item: T) => number,
): T[] {
	const found: T[] = [];
	const seen = new Set([root]);
	const stack = [root];
	while (stack.length > 0) {
		const current = stack.pop() as number;
		for (const child of childrenOf(current)) {
			const pid = pidOf(child);
			if (seen.has(pid)) continue;
			seen.add(pid);
			found.push(child);
			stack.push(pid);
		}
	}
	return found;
}

/**
 * Direct child pids of `pid` from Linux `/proc`, or `undefined` when that
 * cannot say (another platform, or a kernel without `CONFIG_PROC_CHILDREN`).
 */
export function linuxChildPids(pid: number): number[] | undefined {
	if (process.platform !== "linux") return undefined;
	let tasks: string[];
	try {
		tasks = readdirSync(`/proc/${pid}/task`);
	} catch (error) {
		// Process already exited: no children to find, and no need to fork `pgrep`.
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		return undefined;
	}
	const children: number[] = [];
	let readAny = false;
	for (const tid of tasks) {
		try {
			const raw = readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8");
			readAny = true;
			for (const token of raw.trim().split(/\s+/)) {
				const child = Number.parseInt(token, 10);
				if (Number.isInteger(child) && child > 0) children.push(child);
			}
		} catch {
			// Task exited mid-read, or kernel lacks CONFIG_PROC_CHILDREN.
		}
	}
	return readAny ? children : undefined;
}
