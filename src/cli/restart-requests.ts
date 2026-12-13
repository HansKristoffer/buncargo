import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	rmSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { FileLockTimeoutError, withFileLockSync } from "../core/file-lock";
import type { StartReply } from "../core/process/run-output";
import {
	readJsonDocumentSync,
	writeFileAtomicSync,
} from "../core/registry-file";
import {
	type RegistryWaker,
	watchRegistryFiles,
} from "../core/run-registry-watch";
import { getProjectStateDir } from "../core/state-paths";

/**
 * Asking a running `dev` to act on one of its apps from outside it:
 * `buncargo restart <app>` and `buncargo send <app> <keys>`.
 *
 * A request is a JSON line in `.buncargo/<kind>/<session>` that the run
 * watches for via `fs.watch` (with a low-frequency fallback poll), with an id;
 * the run answers it in `<session>.replies/<id>`. A restart the run cannot act
 * on yet (it is still starting) is marked `<id>.queued` first, so the command
 * keeps waiting for the answer instead of giving up on a run that took it.
 * Not a signal: SIGUSR2 to a run from an older buncargo, which has no
 * handler, would kill it.
 */

/** Fallback cadence in case the platform watcher drops an event or cannot attach. */
const FALLBACK_POLL_MS = 2000;
/** Retry cadence only while a request file arrived before `ready()` became true. */
const UNREADY_RETRY_MS = 50;
/** A writer still holds the lock after the file creation event. */
const APPEND_RETRY_MS = 1;
/**
 * How often a command waiting on the run (`awaitRestartTaken`, the replies)
 * reads anyway: it wakes when the request is taken or the reply lands, and
 * this is for a change the watcher missed.
 */
const CLIENT_FALLBACK_MS = 250;

type RequestKind = "restart" | "send";

function requestFile(root: string, sessionId: string, kind: RequestKind) {
	return join(getProjectStateDir(root), kind, sessionId);
}

/** Wake when one of `paths` is created, replaced or removed, or on the fallback. */
function watchPaths(paths: readonly string[]): RegistryWaker {
	// Watching makes the directory: one this wait made (a replies directory
	// the run has not written to yet) goes again with the wait, if still
	// empty, so a run that never answers leaves none behind.
	const made = [...new Set(paths.map((path) => dirname(path)))].filter(
		(dir) => !existsSync(dir),
	);
	const waker = watchRegistryFiles(
		paths.map((path) => ({ dir: dirname(path), name: basename(path) })),
		{ fallbackMs: CLIENT_FALLBACK_MS },
	);
	return {
		...waker,
		close() {
			waker.close();
			for (const dir of made) {
				try {
					rmdirSync(dir);
				} catch {
					// Not empty (an answer landed meanwhile) or gone already.
				}
			}
		},
	};
}

function appendRequest(
	root: string,
	sessionId: string,
	kind: RequestKind,
	line: string,
): void {
	const file = requestFile(root, sessionId, kind);
	const dir = dirname(file);
	mkdirSync(dir, { recursive: true });
	// Opening the file wakes the reader before the write. Keep it from
	// renaming the open file away. Reuse one lock per kind across runs.
	withFileLockSync(dir, () => appendFileSync(file, `${line}\n`));
}

function requestLines(file: string): string[] {
	return readFileSync(file, "utf8").split("\n").filter(Boolean);
}

/**
 * Hand each batch of requests to `handle` as it arrives, until the returned
 * stop, which also drops the answers nobody collected. Requests wait in their
 * file until `ready()`: one read before the run can act on it would be lost.
 */
function watchRequests(
	root: string,
	sessionId: string,
	kind: RequestKind,
	handle: (lines: string[]) => void,
	ready: () => boolean,
): () => void {
	const file = requestFile(root, sessionId, kind);
	const taken = `${file}.taken`;
	const changes = watchRegistryFiles(
		[{ dir: dirname(file), name: sessionId }],
		{ fallbackMs: FALLBACK_POLL_MS },
	);
	let stopped = false;

	/** Hand over what is waiting; when to look again without a change. */
	const drain = (): number => {
		if (!existsSync(file)) return Number.POSITIVE_INFINITY;
		if (!ready()) return Date.now() + UNREADY_RETRY_MS;

		let lines: string[];
		try {
			// Never block the supervisor on a writer. Once renamed, the batch
			// is ours and new requests can arrive while we read it.
			withFileLockSync(dirname(file), () => renameSync(file, taken), {
				timeoutMs: 0,
			});
			lines = requestLines(taken);
			rmSync(taken, { force: true });
		} catch (error) {
			if (error instanceof FileLockTimeoutError)
				return Date.now() + APPEND_RETRY_MS;
			return Number.POSITIVE_INFINITY;
		}
		handle(lines);
		// A request appended while `handle` ran (or just after the rename)
		// lands in a fresh `file`: look again right away.
		return 0;
	};

	queueMicrotask(async () => {
		while (!stopped) await changes.next(drain());
	});

	return () => {
		stopped = true;
		changes.close();
		rmSync(file, { force: true });
		rmSync(repliesDir(root, sessionId, kind), { recursive: true, force: true });
	};
}

/** Ask the run to restart `app`; the id its answer is filed under. */
export function requestRestart(
	root: string,
	sessionId: string,
	app: string,
): string {
	const id = crypto.randomUUID();
	appendRequest(root, sessionId, "restart", JSON.stringify({ id, app }));
	return id;
}

/**
 * Whether a run took this session's restart requests within `timeoutMs`:
 * their file is gone. Only `buncargo dev` reads them, and it does from the
 * moment its first app spawns, so an app with a pid whose requests stay put
 * belongs to a run that never will (a library `start()`).
 */
export async function awaitRestartTaken(
	root: string,
	sessionId: string,
	timeoutMs: number,
	/** Gives up at once, as not taken, when the caller stops waiting. */
	signal?: AbortSignal,
): Promise<boolean> {
	const file = requestFile(root, sessionId, "restart");
	const deadline = Date.now() + timeoutMs;
	// Watching before the first look: the run renames the file away.
	const waker = watchPaths([file]);
	const onAbort = () => waker.wake();
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		while (existsSync(file)) {
			if (signal?.aborted || Date.now() >= deadline) return false;
			await waker.next(deadline);
		}
		return true;
	} finally {
		signal?.removeEventListener("abort", onAbort);
		waker.close();
	}
}

/**
 * Take back request `id` nobody took, leaving any other request in the
 * file.
 */
export function withdrawRestartRequest(
	root: string,
	sessionId: string,
	id: string,
): void {
	const file = requestFile(root, sessionId, "restart");
	withFileLockSync(dirname(file), () => {
		if (!existsSync(file)) return;
		// Other waiters treat a missing file as taken, even during withdrawal.
		const kept = requestLines(file).filter(
			(line) => parseRequest(line)?.id !== id,
		);
		if (kept.length > 0) writeFileAtomicSync(file, `${kept.join("\n")}\n`);
		else rmSync(file, { force: true });
	});
}

/**
 * The run's answer to one restart: the app's process was replaced, the
 * replacement failed, or the app is not the run's to restart (reused from
 * another terminal, or the run is ending). For an app the run left out:
 * its start began (with the apps it requires), or the run refused it.
 * `began` with `reseed`: the run reruns the seed, this command, once the
 * app is ready again (`ephemeralData`).
 */
export type RestartReply =
	| { status: "began"; reseed?: string }
	| StartReply
	| { status: "failed"; reason: string }
	| { status: "not-ours"; reason: string };

/**
 * Restart each requested app as it is asked for, until the returned stop,
 * and answer each request with what came of it. Two requests for one app in
 * a batch share one restart. Requests wait until `ready()`: the run can
 * restart nothing before its apps have spawned. `restart` calls `queued`
 * when it waits for the run's startup before it can act, which marks each
 * request queued for the command waiting on it.
 */
export function watchRestartRequests(
	root: string,
	sessionId: string,
	restart: (app: string, queued: () => void) => Promise<RestartReply>,
	ready: () => boolean,
): () => void {
	return watchRequests(
		root,
		sessionId,
		"restart",
		(lines) => {
			const requests = lines.flatMap((line) => {
				const request = parseRequest(line);
				return request?.id === undefined
					? []
					: [{ id: request.id, app: request.app }];
			});

			for (const [app, asked] of Map.groupBy(requests, (entry) => entry.app)) {
				const queued = () => {
					for (const { id } of asked) {
						writeReply(root, sessionId, "restart", id, QUEUED, ".queued");
					}
				};
				void restart(app, queued).then((reply) => {
					for (const { id } of asked) {
						writeReply(root, sessionId, "restart", id, reply);
					}
				});
			}
		},
		ready,
	);
}

/** A request line; `undefined` for a torn one, whose request is lost, not the run. */
function parseRequest(
	line: string,
): { id: string | undefined; app: string; text: unknown } | undefined {
	try {
		const { id, app, text } = JSON.parse(line) as Record<string, unknown>;
		if (typeof app !== "string") return undefined;

		return { id: typeof id === "string" ? id : undefined, app, text };
	} catch {
		return undefined;
	}
}

/** The interim marker of a request the run took and will act on once its startup is done. */
const QUEUED = { status: "queued" } as const;

/** How often a command waiting on a queued request checks that the run is still there. */
const QUEUED_LIVENESS_MS = 1000;

/** How a wait for a restart's answer ended. */
interface RestartAnswer {
	/** `undefined` when none came (see `ended`). */
	reply: RestartReply | undefined;
	/** The run marked it queued behind its startup before it answered. */
	queued: boolean;
	/**
	 * Without a reply: `no-answer` within `answerMs`, the run ended while the
	 * request was queued (`run-ended`), or `queuedUntil` passed (`timed-out`).
	 */
	ended: "answered" | "no-answer" | "run-ended" | "timed-out";
}

/**
 * The run's answer to restart request `id`. Unqueued, it has `answerMs`;
 * once the run marks it queued (still starting), it waits until
 * `queuedUntil` (`Infinity` for as long as the run lives) and while
 * `runAlive()` says the run is there, calling `onQueued` once.
 */
export async function awaitRestartReply(
	root: string,
	sessionId: string,
	id: string,
	options: {
		answerMs: number;
		queuedUntil: number;
		runAlive: () => Promise<boolean>;
		onQueued: () => void | Promise<void>;
		/** Gives up at once, as `no-answer`, when the caller stops waiting. */
		signal?: AbortSignal;
	},
): Promise<RestartAnswer> {
	const path = join(repliesDir(root, sessionId, "restart"), id);
	const marker = `${path}.queued`;
	const read = () => readReply<RestartReply>(path, marker);

	let deadline = Date.now() + options.answerMs;
	let queued = false;
	// Answered between the read and the check, or not at all.
	const last = (ended: RestartAnswer["ended"]): RestartAnswer => {
		const late = read();
		return late
			? { reply: late, queued, ended: "answered" }
			: { reply: undefined, queued, ended };
	};

	const waker = watchPaths([path, marker]);
	const { signal } = options;
	const onAbort = () => waker.wake();
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		for (;;) {
			const reply = read();
			if (reply) return { reply, queued, ended: "answered" };
			if (signal?.aborted) return last("no-answer");

			if (!queued && existsSync(marker)) {
				queued = true;
				await options.onQueued();
			}
			if (queued && Date.now() >= options.queuedUntil) {
				return last("timed-out");
			}
			if (queued && Date.now() >= deadline) {
				if (!(await options.runAlive())) return last("run-ended");
				deadline = Date.now() + QUEUED_LIVENESS_MS;
			}
			if (!queued && Date.now() >= deadline) return last("no-answer");

			const wakeBy = queued
				? Math.min(deadline, options.queuedUntil)
				: deadline;
			await waker.next(wakeBy);
		}
	} finally {
		signal?.removeEventListener("abort", onAbort);
		waker.close();
	}
}

/** A reply file, once there: read, and removed with its queued marker. */
function readReply<T>(path: string, marker?: string): T | undefined {
	// The run writes only replies of the kind this request asked for.
	const reply = readJsonDocumentSync(path, (value) => value as T);
	if (reply === undefined) return undefined;

	rmSync(path, { force: true });
	if (marker) rmSync(marker, { force: true });
	return reply;
}

/** Ask the run to type `text` into `app`; the id its answer is filed under. */
export function requestSend(
	root: string,
	sessionId: string,
	app: string,
	text: string,
): string {
	const id = crypto.randomUUID();
	appendRequest(root, sessionId, "send", JSON.stringify({ id, app, text }));
	return id;
}

/**
 * The run's answer to one send: typed, or why not. `send` waits for it, so a
 * key that reached no app is an exit code rather than a line in the run's log.
 */
type SendReply = { delivered: true } | { delivered: false; reason: string };

const REQUEST_ID = /^[\w-]+$/;

function repliesDir(
	root: string,
	sessionId: string,
	kind: RequestKind,
): string {
	return `${requestFile(root, sessionId, kind)}.replies`;
}

function writeReply(
	root: string,
	sessionId: string,
	kind: RequestKind,
	id: string,
	reply: SendReply | RestartReply | typeof QUEUED,
	suffix: "" | ".queued" = "",
): void {
	// A request line is not trusted to name a path.
	if (!REQUEST_ID.test(id)) return;
	const dir = repliesDir(root, sessionId, kind);

	try {
		writeFileAtomicSync(join(dir, `${id}${suffix}`), JSON.stringify(reply));
	} catch {
		// The request was handled; only the answer is lost, and the command says so.
	}
}

/**
 * Type each requested text into its app, in order, until the returned stop.
 * `send` returns why it could not, or `undefined` once it typed it.
 */
export function watchSendRequests(
	root: string,
	sessionId: string,
	send: (app: string, text: string) => string | undefined,
): () => void {
	return watchRequests(
		root,
		sessionId,
		"send",
		(lines) => {
			for (const line of lines) {
				const request = parseRequest(line);
				if (!request || typeof request.text !== "string") continue;

				try {
					const refusal = send(request.app, request.text);
					if (request.id === undefined) continue;

					const reply: SendReply =
						refusal === undefined
							? { delivered: true }
							: { delivered: false, reason: refusal };
					writeReply(root, sessionId, "send", request.id, reply);
				} catch {
					// A failed write loses this request, not the run.
				}
			}
		},
		// Always ready: a send the run cannot deliver is answered with why.
		() => true,
	);
}

/** The run's answer to send request `id`, or `undefined` when none came in time. */
export async function awaitSendReply(
	root: string,
	sessionId: string,
	id: string,
	timeoutMs: number,
): Promise<SendReply | undefined> {
	const path = join(repliesDir(root, sessionId, "send"), id);
	const deadline = Date.now() + timeoutMs;
	const waker = watchPaths([path]);
	try {
		for (;;) {
			const reply = readReply<SendReply>(path);
			if (reply) return reply;
			if (Date.now() >= deadline) return undefined;
			await waker.next(deadline);
		}
	} finally {
		waker.close();
	}
}
