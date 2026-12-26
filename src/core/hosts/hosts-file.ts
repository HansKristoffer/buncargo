import { readFileSync, statSync, writeFileSync } from "node:fs";
import { writeFileAtomicSync } from "../registry-file";
import type { PrivilegedRunner } from "./privileged";

export const HOSTS_BLOCK_START = "# buncargo-start";
export const HOSTS_BLOCK_END = "# buncargo-end";
export const DEFAULT_HOSTS_FILE = "/etc/hosts";

export function buildHostsBlock(hostnames: string[]): string {
	const unique = [...new Set(hostnames)].sort();
	const lines = unique.flatMap((hostname) => [
		`127.0.0.1 ${hostname}`,
		`::1 ${hostname}`,
	]);
	return [HOSTS_BLOCK_START, ...lines, HOSTS_BLOCK_END].join("\n");
}

/**
 * Where the managed block is: the first end marker, and the start marker
 * closest before it. Pairing the first start instead would let one whose end
 * was lost delete every user line up to the next block's end.
 */
function findManagedBlock(
	contents: string,
): { start: number; end: number } | undefined {
	let start = contents.indexOf(HOSTS_BLOCK_START);
	while (start !== -1) {
		const end = contents.indexOf(HOSTS_BLOCK_END, start);
		if (end === -1) return undefined;

		const next = contents.indexOf(
			HOSTS_BLOCK_START,
			start + HOSTS_BLOCK_START.length,
		);
		const orphan = next !== -1 && next < end;
		if (!orphan) return { start, end };

		start = next;
	}

	return undefined;
}

/** The user's own lines, before and after the managed block. */
function withoutManagedBlock(contents: string): {
	before: string;
	after: string;
} {
	const found = findManagedBlock(contents);
	if (!found) return { before: contents.trimEnd(), after: "" };

	return {
		before: contents.slice(0, found.start).trimEnd(),
		after: contents.slice(found.end + HOSTS_BLOCK_END.length).trimStart(),
	};
}

export function applyHostsBlock(contents: string, hostnames: string[]): string {
	const { before, after } = withoutManagedBlock(contents);

	if (hostnames.length === 0) {
		const remaining = [before, after].filter(Boolean).join("\n");
		return remaining + (before || after ? "\n" : "");
	}

	const parts = [before, buildHostsBlock(hostnames), after].filter(Boolean);
	return `${parts.join("\n\n")}\n`;
}

/**
 * Replace the hosts file by a rename: every name resolution on the machine
 * reads it, and must never see it truncated. A bind-mounted `/etc/hosts` (a
 * container's) refuses the rename with EBUSY, hence the direct write.
 */
function writeHostsFileAtomically(filePath: string, contents: string): void {
	const mode = statSync(filePath).mode & 0o777;

	try {
		writeFileAtomicSync(filePath, contents, { mode });
	} catch (error) {
		try {
			writeFileSync(filePath, contents);
		} catch {
			// Report the original failure: it is the one that explains why.
			throw error;
		}
	}
}

export function syncHostsFile(
	hostnames: string[],
	filePath = DEFAULT_HOSTS_FILE,
): void {
	const current = readFileSync(filePath, "utf-8");
	const next = applyHostsBlock(current, hostnames);

	if (next !== current) {
		writeHostsFileAtomically(filePath, next);
	}
}

function isPermissionError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "EACCES" || code === "EPERM";
}

/**
 * Remove the managed block, through `sudo` when this user cannot write it: the
 * root daemon wrote it, and left behind it points at a proxy that is gone.
 */
export function cleanHostsFileAsRoot(
	runner: Pick<PrivilegedRunner, "writeFile">,
	filePath: string,
): void {
	try {
		syncHostsFile([], filePath);
		return;
	} catch (error) {
		if (!isPermissionError(error)) throw error;
	}

	const current = readFileSync(filePath, "utf-8");
	const next = applyHostsBlock(current, []);
	if (next !== current) runner.writeFile(filePath, next);
}
