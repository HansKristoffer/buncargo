import { execAsync } from "./process/exec";
import {
	encodeBirths,
	isLivePid,
	ownerHolds,
	parsePsBirths,
	type RecordedOwner,
	readProcessIdentities,
	wantedPids,
} from "./process-identity-sync";
import { recordStartupMetric } from "./startup-metrics";

async function psBirthsAsync(
	pids: readonly number[],
	signal?: AbortSignal,
): Promise<Map<number, string>> {
	recordStartupMetric("processIdentityReads");
	const result = await execAsync(
		["ps", "-o", "pid=,lstart=", "-p", pids.join(",")],
		process.cwd(),
		{},
		{
			env: { LC_ALL: "C", TZ: "UTC" },
			timeoutMs: 1000,
			killGraceMs: 0,
			maxBufferBytes: 1024 * 1024,
			throwOnError: false,
			signal,
		},
	);
	signal?.throwIfAborted();
	return parsePsBirths(result.stdout);
}

/** Async counterpart: inspection failures are unknown; cancellation still rejects. */
export async function readProcessIdentitiesAsync(
	pids: readonly number[],
	signal?: AbortSignal,
): Promise<Map<number, string>> {
	signal?.throwIfAborted();
	// `/proc` reads never leave the kernel; only macOS's `ps` is worth awaiting.
	if (process.platform === "linux") return readProcessIdentities(pids);

	const wanted = wantedPids(pids);
	if (wanted.length === 0) return new Map();
	return encodeBirths(await psBirthsAsync(wanted, signal));
}

export async function readProcessIdentityAsync(
	pid: number,
	signal?: AbortSignal,
): Promise<string | undefined> {
	return (await readProcessIdentitiesAsync([pid], signal)).get(pid);
}

/** Process birth identity survives exec but changes when an OS reuses a pid. */
export function readProcessIdentity(pid: number): string | undefined {
	return readProcessIdentities([pid]).get(pid);
}

let currentIdentity: string | undefined;

/** The current process cannot change birth identity during its lifetime. */
export async function readCurrentProcessIdentityAsync(
	signal?: AbortSignal,
): Promise<string | undefined> {
	signal?.throwIfAborted();
	currentIdentity ??= await readProcessIdentityAsync(process.pid, signal);
	return currentIdentity;
}

/**
 * Whether `pid` is still the process that was recorded, for deciding to act on
 * it, such as signalling it. "Cannot tell" has to mean "no" here.
 */
export function matchesProcessIdentity(
	pid: number,
	identity?: string,
): boolean {
	if (!isLivePid(pid)) return false;
	if (identity === undefined) return true;
	return readProcessIdentity(pid) === identity;
}

export async function matchesProcessIdentityAsync(
	pid: number,
	identity?: string,
): Promise<boolean> {
	return (await checkProcessIdentityAsync(pid, identity)) === "match";
}

/**
 * `unreadable`: the pid runs, but its birth could not be read (`ps` failed or
 * timed out). Not a mismatch: a caller about to report a process stopped must
 * not read it as "already gone".
 */
export type ProcessIdentityCheck = "match" | "mismatch" | "unreadable";

/** {@link matchesProcessIdentityAsync}, telling "cannot tell" apart from "no". */
export async function checkProcessIdentityAsync(
	pid: number,
	identity?: string,
	signal?: AbortSignal,
): Promise<ProcessIdentityCheck> {
	const [check] = await checkProcessIdentitiesAsync(
		[{ pid, identity }],
		signal,
	);
	return check;
}

/**
 * {@link checkProcessIdentityAsync} for a whole list, with one `ps` between
 * them, in the list's order.
 */
export async function checkProcessIdentitiesAsync(
	entries: readonly { pid: number; identity?: string }[],
	signal?: AbortSignal,
): Promise<ProcessIdentityCheck[]> {
	signal?.throwIfAborted();
	const asked = entries.filter(
		(entry) => entry.identity !== undefined && isLivePid(entry.pid),
	);
	const actual = await readProcessIdentitiesAsync(
		asked.map((entry) => entry.pid),
		signal,
	);

	// After the read: Linux reads nothing for a pid that exited during it.
	return entries.map(({ pid, identity }): ProcessIdentityCheck => {
		if (!isLivePid(pid)) return "mismatch";
		if (identity === undefined) return "match";

		const current = actual.get(pid);
		if (current === undefined) return "unreadable";
		return current === identity ? "match" : "mismatch";
	});
}

/** `ownersAliveSync`'s forgiving rule, asynchronously: for liveness, never for signalling. */
export async function processIdentityMatcherAsync(
	entries: readonly RecordedOwner[],
): Promise<(owner: RecordedOwner) => boolean> {
	const alive = new Set(entries.map((entry) => entry.pid).filter(isLivePid));
	const identities = await readProcessIdentitiesAsync([...alive]);
	return (owner) => alive.has(owner.pid) && ownerHolds(owner, identities);
}
