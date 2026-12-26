import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isProcessAlive } from "./process/lifecycle";
import { sha256Hex } from "./sha256";
import { recordStartupMetric } from "./startup-metrics";

/**
 * Marks an identity any process can check, whatever its environment: on macOS
 * `ps` is always asked in the C locale and UTC, or a watchdog started from
 * another shell would read a live run as dead.
 */
const IDENTITY_PREFIX = "v2:";
let bootId: string | undefined;

/** Birth on Linux: boot id and start tick. */
function linuxBirth(pid: number): string | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
		if (!start) return undefined;
		bootId ??= readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
		return `${bootId}:${start}`;
	} catch {
		// The pid exited, or `/proc` is unreadable: cannot inspect.
		return undefined;
	}
}

export function parsePsBirths(stdout: string): Map<number, string> {
	const births = new Map<number, string>();
	for (const raw of stdout.split("\n")) {
		const line = raw.trim();
		const boundary = line.indexOf(" ");
		if (boundary <= 0) continue;
		const pid = Number.parseInt(line.slice(0, boundary), 10);
		const birth = line.slice(boundary + 1).trim();
		if (Number.isInteger(pid) && birth) births.set(pid, birth);
	}
	return births;
}

/**
 * Birth on macOS: `ps -o lstart` for many pids in one fork.
 *
 * Reads stdout whatever the exit status: `ps` exits non-zero when a requested
 * pid is missing, yet still prints the ones it found.
 */
function psBirths(pids: readonly number[]): Map<number, string> {
	try {
		recordStartupMetric("subprocesses");
		recordStartupMetric("processIdentityReads");
		const { stdout = "" } = spawnSync(
			"ps",
			["-o", "pid=,lstart=", "-p", pids.join(",")],
			{
				encoding: "utf8",
				timeout: 1000,
				env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
				stdio: ["ignore", "pipe", "ignore"],
			},
		);
		return parsePsBirths(stdout);
	} catch {
		// A `ps` that cannot run reads as "cannot inspect".
	}
	return new Map();
}

// Pid 0 and 1 are never a run's process, and `ps` refuses the whole batch when
// one of its pids is not a pid at all.
function isInspectablePid(pid: number): boolean {
	return Number.isInteger(pid) && pid > 1;
}

export function isLivePid(pid: number): boolean {
	return isInspectablePid(pid) && isProcessAlive(pid);
}

export function wantedPids(pids: readonly number[]): number[] {
	return [...new Set(pids)].filter(isInspectablePid);
}

export function encodeBirths(births: Map<number, string>): Map<number, string> {
	return new Map(
		[...births].map(([pid, birth]) => [
			pid,
			`${IDENTITY_PREFIX}${sha256Hex(birth)}`,
		]),
	);
}

/**
 * Birth identity for many pids with one `ps`. Pids absent from the result are
 * not running, or could not be read. Never throws.
 */
export function readProcessIdentities(
	pids: readonly number[],
): Map<number, string> {
	const wanted = wantedPids(pids);
	if (wanted.length === 0) return new Map();

	const births =
		process.platform === "linux"
			? new Map(
					wanted.flatMap((pid) => {
						const birth = linuxBirth(pid);
						return birth === undefined ? [] : [[pid, birth] as const];
					}),
				)
			: psBirths(wanted);
	return encodeBirths(births);
}

/** Identities of live pids, as {@link readProcessIdentities} returns them. */
export type ProcessIdentityReader = (
	pids: readonly number[],
) => Map<number, string>;

/**
 * Identity reads remembered per pid: `getEnvVar` inside a `vite.config.ts` runs
 * several times per load, and on macOS each read is a `ps`. A pid seen dead is
 * forgotten, but one that dies and is reused between two calls keeps the identity
 * first read: never for deciding to signal a pid.
 */
export function createProcessIdentityCache(deps: {
	read: ProcessIdentityReader;
	isAlive: (pid: number) => boolean;
}): ProcessIdentityReader {
	const known = new Map<number, string>();
	return (pids) => {
		const identities = new Map<number, string>();
		const unseen: number[] = [];

		for (const pid of wantedPids(pids)) {
			if (!deps.isAlive(pid)) {
				known.delete(pid);
				continue;
			}

			const identity = known.get(pid);
			if (identity === undefined) unseen.push(pid);
			else identities.set(pid, identity);
		}

		if (unseen.length === 0) return identities;

		for (const [pid, identity] of deps.read(unseen)) {
			known.set(pid, identity);
			identities.set(pid, identity);
		}
		return identities;
	};
}

const readProcessIdentitiesCached = createProcessIdentityCache({
	read: readProcessIdentities,
	isAlive: isProcessAlive,
});

/** A run, route or Serve entry's owner as liveness judges it. */
export interface RecordedOwner {
	pid: number;
	processIdentity?: string;
}

/**
 * Whether a live pid is still the owner recorded: its identity holds, or either
 * side has none. This guards tearing down what the owner holds, where "cannot
 * tell" has to mean "leave it"; signalling uses the strict `matchesProcessIdentity`.
 */
export function ownerHolds(
	{ pid, processIdentity }: RecordedOwner,
	identities: ReadonlyMap<number, string>,
): boolean {
	const actual = identities.get(pid);
	return (
		processIdentity === undefined ||
		actual === undefined ||
		actual === processIdentity
	);
}

/** Whether each owner is still running: its pid is alive and {@link ownerHolds}. */
export function ownersAliveSync(
	owners: readonly RecordedOwner[],
): (owner: RecordedOwner) => boolean {
	const identities = readProcessIdentitiesCached(
		owners.flatMap((owner) =>
			owner.processIdentity === undefined ? [] : [owner.pid],
		),
	);

	return (owner) => isProcessAlive(owner.pid) && ownerHolds(owner, identities);
}
