import { execFileSync } from "node:child_process";
import {
	childrenByParent,
	linuxChildPids,
	walkDescendants,
} from "./process-walk";

function parsePids(output: string): number[] {
	return output
		.split(/\r?\n/)
		.map((line) => Number.parseInt(line.trim(), 10))
		.filter((pid) => Number.isInteger(pid) && pid > 0);
}

/** Build `ppid -> direct child pids` with one `ps` call instead of recursive `pgrep` forks. */
function psChildrenMap(): Map<number, number[]> | undefined {
	try {
		const output = execFileSync("ps", ["-eo", "pid=,ppid="], {
			encoding: "utf-8",
			stdio: ["pipe", "pipe", "pipe"],
		});
		const rows = output.split(/\r?\n/).flatMap((line) => {
			const [pid, ppid] = line.trim().split(/\s+/).map(Number);
			const valid = Number.isInteger(pid) && pid > 0 && Number.isInteger(ppid);
			return valid ? [{ pid, ppid }] : [];
		});
		const byParent = childrenByParent(rows);
		return new Map(
			[...byParent].map(([ppid, children]) => [
				ppid,
				children.map((child) => child.pid),
			]),
		);
	} catch {
		return undefined;
	}
}

function pgrepChildren(pid: number): number[] {
	try {
		const output = execFileSync("pgrep", ["-P", String(pid)], {
			encoding: "utf-8",
			stdio: ["pipe", "pipe", "pipe"],
		});
		return parsePids(output);
	} catch {
		// `pgrep` exits non-zero when the process has no children.
		return [];
	}
}

/** `pid` and every process below it: from `/proc`, else one `ps`, else `pgrep` per process. */
export function collectProcessTree(pid: number): number[] {
	let psChildren: Map<number, number[]> | null | undefined;
	const childrenOf = (current: number): number[] => {
		const linuxChildren = linuxChildPids(current);
		if (linuxChildren !== undefined) return linuxChildren;

		psChildren ??= psChildrenMap() ?? null;
		if (psChildren !== null) return psChildren.get(current) ?? [];
		return pgrepChildren(current);
	};
	return [pid, ...walkDescendants(pid, childrenOf, (child) => child)];
}

function permissionError(pid: number, signal: NodeJS.Signals): Error {
	return new Error(
		`Cannot signal process ${pid} (${signal}): permission denied. The port may be held by Docker or another user's process.`,
	);
}

function errorCode(error: unknown): string | undefined {
	return error instanceof Error && "code" in error
		? (error as NodeJS.ErrnoException).code
		: undefined;
}

export function signalProcessTree(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(-pid, signal);
		return;
	} catch (error) {
		if (errorCode(error) === "EPERM") {
			throw permissionError(pid, signal);
		}
	}

	for (const childPid of collectProcessTree(pid)) {
		try {
			process.kill(childPid, signal);
		} catch (error) {
			if (errorCode(error) === "EPERM") {
				throw permissionError(childPid, signal);
			}
		}
	}
}
