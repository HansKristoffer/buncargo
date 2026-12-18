import { closeSync, mkdirSync, openSync } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { abortableSleep, exponentialBackoff } from "./deadline";
import type { TaggedError } from "./errors";
import { recordStartupMetric } from "./startup-metrics";
import { chownToInvokingUser } from "./state-paths";

const MAX_LOCK_POLL_MS = 20;
const LOCK_TIMEOUT_MS = 5000;

export class FileLockTimeoutError extends Error implements TaggedError {
	readonly _tag = "FileLockTimeout";
	readonly timeout = true as const;
	readonly code = "BUNCARGO_LOCK_TIMEOUT";
	constructor(
		readonly target: string,
		readonly timeoutMs: number,
	) {
		super(
			`Timed out after ${timeoutMs}ms waiting for exclusive access to ${target}. Another buncargo process is still using it; retry after it finishes.`,
		);
		this.name = "FileLockTimeoutError";
	}
}

/**
 * Kernel locks are tied to the open descriptor, including when a process dies.
 * Never unlink the persistent .lock.v2 inode: another waiter may already have
 * it open, and replacing it would split the lock into two independent owners.
 *
 * Lazy loading keeps bun:ffi out of CLI import/help and Node consumers which
 * only use the pure library modules. Buncargo's runtime is Bun on macOS/Linux.
 */
let loadedFlock: ((fd: number) => boolean) | undefined;

function flockOperation(): (fd: number) => boolean {
	loadedFlock ??= loadFlock();
	return loadedFlock;
}

function loadFlock(): (fd: number) => boolean {
	if (process.platform !== "darwin" && process.platform !== "linux") {
		throw new Error(
			"Exclusive buncargo state locking requires Bun on macOS or Linux. On Windows, run buncargo in WSL.",
		);
	}

	const { dlopen, read } = require("bun:ffi") as typeof import("bun:ffi");
	const errnoSymbol =
		process.platform === "darwin" ? "__error" : "__errno_location";
	const libraries =
		process.platform === "darwin"
			? ["/usr/lib/libSystem.B.dylib"]
			: [
					"libc.so.6",
					`/lib/ld-musl-${process.arch === "arm64" ? "aarch64" : "x86_64"}.so.1`,
				];

	let lastError: unknown;
	for (const path of libraries) {
		try {
			const library = dlopen(path, {
				flock: { args: ["i32", "i32"], returns: "i32" },
				[errnoSymbol]: { args: [], returns: "ptr" },
			});

			return (fd: number) => {
				if (library.symbols.flock(fd, 2 | 4) === 0) return true; // LOCK_EX | LOCK_NB

				const errnoPointer = library.symbols[errnoSymbol]?.();
				if (!errnoPointer) throw new Error("Could not read flock errno");

				// 11 is EAGAIN on Linux, 35 on macOS; 4 is EINTR. All mean "try again".
				const errno = read.i32(errnoPointer as import("bun:ffi").Pointer);
				if (errno === 11 || errno === 35 || errno === 4) return false;

				throw new Error(
					`Could not acquire buncargo file lock (errno ${errno})`,
				);
			};
		} catch (error) {
			lastError = error;
		}
	}

	throw new Error("Could not load the operating system file lock primitive", {
		cause: lastError,
	});
}

/**
 * Take the exclusive kernel lock on an open descriptor without waiting: false
 * while another descriptor holds it. The lock lives as long as the
 * descriptor, so a holder that dies frees it with no pid to judge.
 */
export function tryLockDescriptor(fd: number): boolean {
	return flockOperation()(fd);
}

/**
 * Most registry writes finish in under a millisecond. Retry those promptly,
 * then back off with jitter for a long-running holder. Zero means acquired.
 */
function lockAttempt(target: string, timeoutMs = LOCK_TIMEOUT_MS) {
	if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
		throw new Error("Lock timeout must be a non-negative finite duration");
	}

	const startedAt = performance.now();
	const deadline = startedAt + timeoutMs;
	const flock = flockOperation();
	const backoff = exponentialBackoff({
		initialMs: 1,
		maxMs: MAX_LOCK_POLL_MS,
		jitter: "equal",
	});
	let attempt = 0;
	return (fd: number) => {
		if (flock(fd)) {
			recordStartupMetric("lock wait ms", performance.now() - startedAt);
			return 0;
		}

		const remaining = deadline - performance.now();
		if (remaining <= 0) {
			recordStartupMetric("lock timeouts");
			throw new FileLockTimeoutError(target, timeoutMs);
		}

		return Math.min(remaining, backoff(attempt++));
	};
}

// Workers started together contend for the same registry. Wake just one local
// waiter when we release it. It still has to take flock, and the timed retry
// still covers a different process or another path to the same inode.
const waiters = new Map<string, Set<AbortController>>();

async function waitForRetry(
	target: string,
	delay: number,
	signal?: AbortSignal,
): Promise<void> {
	let pending = waiters.get(target);
	if (!pending) {
		pending = new Set();
		waiters.set(target, pending);
	}

	const wake = new AbortController();
	pending.add(wake);
	try {
		const until = signal ? AbortSignal.any([signal, wake.signal]) : wake.signal;
		await abortableSleep(delay, until);
	} catch (error) {
		if (!wake.signal.aborted) throw error;
	} finally {
		pending.delete(wake);
		if (pending.size === 0) waiters.delete(target);
	}
}

/** Run a mutation exclusively, or reject on bounded contention without running it. */
export async function withFileLock<T>(
	target: string,
	operation: () => Promise<T>,
	options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<T> {
	options.signal?.throwIfAborted();

	const attempt = lockAttempt(target, options.timeoutMs);
	const lockPath = `${target}.lock.v2`;

	await mkdir(dirname(lockPath), { recursive: true });
	const handle = await open(lockPath, "a+", 0o600);
	chownToInvokingUser(lockPath);

	let acquired = false;
	try {
		for (;;) {
			options.signal?.throwIfAborted();
			const delay = attempt(handle.fd);
			if (delay === 0) break;
			await waitForRetry(target, delay, options.signal);
		}
		acquired = true;
		return await operation();
	} finally {
		// Closing releases the lock, after a throw too; no unlink or pid check.
		await handle.close();
		if (acquired) waiters.get(target)?.values().next().value?.abort();
	}
}

/** {@link withFileLock} for a synchronous caller. Blocks the thread while it waits. */
export function withFileLockSync<T>(
	target: string,
	operation: () => T,
	options: { timeoutMs?: number } = {},
): T {
	const attempt = lockAttempt(target, options.timeoutMs);
	const lockPath = `${target}.lock.v2`;

	mkdirSync(dirname(lockPath), { recursive: true });
	const fd = openSync(lockPath, "a+", 0o600);
	chownToInvokingUser(lockPath);

	try {
		for (;;) {
			const delay = attempt(fd);
			if (delay === 0) break;
			Bun.sleepSync(delay);
		}
		return operation();
	} finally {
		closeSync(fd);
	}
}
