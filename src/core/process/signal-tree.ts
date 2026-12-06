import { runSync } from "./exec";
import {
	childrenByParent,
	linuxChildPids,
	walkDescendants,
} from "./process-walk";

/** `ppid -> direct child pids` from one `ps`; empty when `ps` cannot run. */
function psChildrenMap(): Map<number, number[]> {
	const { exitCode, stdout } = runSync(["ps", "-eo", "pid=,ppid="]);
	const lines = exitCode === 0 ? stdout.split(/\r?\n/) : [];
	const rows = lines.flatMap((line) => {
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
}

/** `pid` and every process below it: from `/proc`, else from one `ps`. */
export function collectProcessTree(pid: number): number[] {
	let psChildren: Map<number, number[]> | undefined;
	const childrenOf = (current: number): number[] => {
		const linuxChildren = linuxChildPids(current);
		if (linuxChildren !== undefined) return linuxChildren;

		psChildren ??= psChildrenMap();
		return psChildren.get(current) ?? [];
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
