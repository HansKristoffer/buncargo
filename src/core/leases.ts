import { isRecord } from "hanzio";
import { withFileLock } from "./file-lock";
import {
	processIdentityMatcherAsync,
	readCurrentProcessIdentityAsync,
} from "./process-identity";
import { defineListRegistry } from "./registry-file";
import { sha256Hex } from "./sha256";
import { chownToInvokingUser, stateFilePath } from "./state-paths";

/**
 * Exclusive leases: an external resource only one run may use at a time.
 *
 * A Shopify dev app is one: whoever last ran `shopify app dev` rewrites its
 * app URL, so two worktrees on one app silently break each other. The lease
 * is held by the run's process (`dev`, or a script's `start()`; not the app),
 * is checked and written under one lock so two runs starting together cannot
 * both win, and needs no release to survive a crash: a holder whose process
 * is gone holds nothing.
 */

export interface LeaseEntry {
	key: string;
	sessionId: string;
	/** The run's process holding it. */
	pid: number;
	processIdentity?: string;
	/** The app it was taken for. */
	app: string;
	projectName: string;
	root: string;
	worktree: string | null;
	branch?: string;
	acquiredAt: string;
}

export type LeaseRequest = Omit<
	LeaseEntry,
	"pid" | "processIdentity" | "acquiredAt"
>;

type LeaseResult = { ok: true } | { ok: false; holder: LeaseEntry };

const FILENAME = "leases.json";

function isLeaseEntry(value: unknown): value is LeaseEntry {
	return (
		isRecord(value) &&
		typeof value.key === "string" &&
		typeof value.sessionId === "string" &&
		typeof value.pid === "number" &&
		typeof value.app === "string" &&
		typeof value.projectName === "string" &&
		typeof value.root === "string" &&
		typeof value.acquiredAt === "string"
	);
}

const registry = defineListRegistry<LeaseEntry>({
	version: 1,
	key: "leases",
	isEntry: isLeaseEntry,
	afterWrite: chownToInvokingUser,
});

function getLeasesPath(): string {
	return stateFilePath(FILENAME);
}

async function liveOnly(entries: LeaseEntry[]): Promise<LeaseEntry[]> {
	const alive = await processIdentityMatcherAsync(entries);
	return entries.filter((entry) => alive(entry.pid, entry.processIdentity));
}

/** Who holds what right now. */
export async function readLeases(): Promise<LeaseEntry[]> {
	return liveOnly(await registry.read(getLeasesPath()));
}

type LeaseOptions = { signal?: AbortSignal };

/** Hold one key's gate: a takeover keeps every other claim of the key out until it is decided. */
function withTransferGate<T>(
	key: string,
	{ signal }: LeaseOptions,
	operation: () => Promise<T>,
): Promise<T> {
	const gate = `${getLeasesPath()}.transfer-${sha256Hex(key)}`;
	return withFileLock(gate, operation, { signal, timeoutMs: 30_000 });
}

/** Under the registry lock: the leases held now, and who holds `key`. */
function withHolder<T>(
	key: string,
	options: LeaseOptions,
	operation: (holder: LeaseEntry | undefined, live: LeaseEntry[]) => Promise<T>,
): Promise<T> {
	const path = getLeasesPath();
	return withFileLock(
		path,
		async () => {
			const live = await liveOnly(await registry.read(path));
			const holder = live.find((entry) => entry.key === key);
			return operation(holder, live);
		},
		options,
	);
}

function sameHolder(left: LeaseEntry, right: LeaseEntry): boolean {
	return (
		left.key === right.key &&
		left.sessionId === right.sessionId &&
		left.pid === right.pid &&
		left.processIdentity === right.processIdentity &&
		left.acquiredAt === right.acquiredAt
	);
}

async function writeLease(
	live: LeaseEntry[],
	request: LeaseRequest,
): Promise<void> {
	await registry.write(getLeasesPath(), [
		...live.filter((entry) => entry.key !== request.key),
		{
			...request,
			pid: process.pid,
			processIdentity: await readCurrentProcessIdentityAsync(),
			acquiredAt: new Date().toISOString(),
		},
	]);
}

/**
 * Take a lease, or report who holds it. Re-acquiring your own is a no-op, and
 * a holder whose process is gone is dropped on the way.
 */
export async function acquireLease(
	request: LeaseRequest,
	options: LeaseOptions = {},
): Promise<LeaseResult> {
	return withTransferGate(request.key, options, () =>
		withHolder(request.key, options, async (holder, live) => {
			if (holder) {
				return holder.sessionId === request.sessionId
					? { ok: true }
					: { ok: false, holder };
			}

			options.signal?.throwIfAborted();
			await writeLease(live, request);
			return { ok: true };
		}),
	);
}

type TransferResult =
	| { ok: true }
	| { ok: false; reason: "changed"; holder?: LeaseEntry }
	| { ok: false; reason: "stop-refused"; holder: LeaseEntry };

/**
 * Transfer only the ownership the caller observed, after its app has stopped.
 * The per-key gate excludes competing claims across the stop. The registry
 * lock is released while stopping so the old run can release its leases.
 */
export async function transferLease(
	request: LeaseRequest,
	expected: LeaseEntry,
	stop: (holder: LeaseEntry) => Promise<boolean>,
	options: LeaseOptions = {},
): Promise<TransferResult> {
	return withTransferGate(request.key, options, async () => {
		const holder = await withHolder(request.key, options, async (held) => held);
		if (!holder || !sameHolder(holder, expected)) {
			return { ok: false, reason: "changed", holder };
		}
		options.signal?.throwIfAborted();

		if (!(await stop(holder))) {
			return { ok: false, reason: "stop-refused", holder };
		}

		return withHolder(request.key, options, async (current, live) => {
			if (current && !sameHolder(current, expected)) {
				return { ok: false, reason: "changed", holder: current };
			}
			options.signal?.throwIfAborted();
			await writeLease(live, request);
			return { ok: true };
		});
	});
}

/** Give up every lease a session holds, or only the `keys` named. */
export async function releaseLeases(
	sessionId: string,
	options: { keys?: readonly string[] } = {},
): Promise<void> {
	const path = getLeasesPath();
	const keys = options.keys && new Set(options.keys);
	if (keys?.size === 0) return;

	await withFileLock(path, async () => {
		const entries = await registry.read(path);

		// Dropping dead holders on the way keeps the file from growing.
		const kept = (await liveOnly(entries)).filter(
			(entry) =>
				entry.sessionId !== sessionId ||
				(keys !== undefined && !keys.has(entry.key)),
		);
		if (kept.length !== entries.length) await registry.write(path, kept);
	});
}

/** One line naming a holder, for refusals and listings. */
export function describeLeaseHolder(holder: LeaseEntry): string {
	const where = [holder.worktree ?? "main checkout", holder.branch]
		.filter(Boolean)
		.join(", ");
	return `${holder.projectName} (${where}), app "${holder.app}", pid ${holder.pid}`;
}
