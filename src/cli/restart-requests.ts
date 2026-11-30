import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	type FSWatcher,
	mkdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	rmSync,
	watch,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { StartReply } from "../core/process/run-output";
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
	mkdirSync(join(file, ".."), { recursive: true });
	appendFileSync(file, `${line}\n`);
}

/**
 * Moves `file` to `aside` before reading it, so a request appended meanwhile
 * lands in a new file instead of being deleted unread. Throws when `file` is
 * gone (taken or withdrawn already).
 */
function takeRequestLines(file: string, aside: string): string[] {
	renameSync(file, aside);
	const lines = readFileSync(aside, "utf8").split("\n").filter(Boolean);
	rmSync(aside, { force: true });
	return lines;
}

/**
 * Hand each batch of requests to `handle` as it arrives, until the returned
 * stop. Requests wait in their file until `ready()`: one read before the run
 * can act on it would be lost.
 */
function watchRequests(
	root: string,
	sessionId: string,
	kind: RequestKind,
	handle: (lines: string[]) => void,
	ready: () => boolean,
): () => void {
	const file = requestFile(root, sessionId, kind);
	const dir = dirname(file);
	const taken = `${file}.taken`;
	let stopped = false;
	let unreadyTimer: ReturnType<typeof setTimeout> | undefined;
	let watcher: FSWatcher | undefined;

	const scheduleUnreadyRetry = () => {
		if (stopped || unreadyTimer) return;
		unreadyTimer = setTimeout(() => {
			unreadyTimer = undefined;
			drain();
		}, UNREADY_RETRY_MS);
		unreadyTimer.unref?.();
	};

	const drain = () => {
		if (stopped || !existsSync(file)) return;
		if (!ready()) {
			scheduleUnreadyRetry();
			return;
		}

		let lines: string[];
		try {
			lines = takeRequestLines(file, taken);
		} catch {
			return;
		}

		handle(lines);
		// A request appended while `handle` ran (or just after rename) lands in a
		// fresh `file`; drain it right away instead of waiting for another event.
		if (!stopped && existsSync(file)) queueMicrotask(drain);
	};

	try {
		mkdirSync(dir, { recursive: true });
		watcher = watch(dir, { persistent: false }, (_event, filename) => {
			if (!filename || String(filename) === sessionId) drain();
		});
		watcher.on("error", () => {
			// Fallback timer below keeps working if the OS watcher errors out.
			watcher?.close();
			watcher = undefined;
		});
	} catch {
		// Unwatchable filesystem: the fallback interval below still delivers requests.
	}

	const fallback = setInterval(drain, FALLBACK_POLL_MS);
	fallback.unref?.();
	queueMicrotask(drain);

	return () => {
		stopped = true;
		clearInterval(fallback);
		if (unreadyTimer) clearTimeout(unreadyTimer);
		watcher?.close();
		rmSync(file, { force: true });
	};
}

/** Ask the run to restart `app`; the id its answer is filed under. */
export function requestRestart(
	root: string,
	sessionId: string,
	app: string,
): string {
	const id = randomUUID();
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
): Promise<boolean> {
	const file = requestFile(root, sessionId, "restart");
	const deadline = Date.now() + timeoutMs;
	// Watching before the first look: the run renames the file away.
	const waker = watchPaths([file]);
	try {
		while (existsSync(file)) {
			if (Date.now() >= deadline) return false;
			await waker.next(deadline);
		}
		return true;
	} finally {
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
	const aside = `${file}.withdrawn-${randomUUID()}`;

	let lines: string[];
	try {
		lines = takeRequestLines(file, aside);
	} catch {
		// Taken after all, or already withdrawn.
		return;
	}

	const kept = lines.filter((line) => parseRequest(line)?.id !== id);
	if (kept.length > 0) appendFileSync(file, `${kept.join("\n")}\n`);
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
	const stop = watchRequests(
		root,
		sessionId,
		"restart",
		(lines) => {
			const requests = lines.flatMap((line) => parseRequest(line) ?? []);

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

	return () => {
		stop();
		rmSync(repliesDir(root, sessionId, "restart"), {
			recursive: true,
			force: true,
		});
	};
}

function parseRequest(line: string): { id: string; app: string } | undefined {
	try {
		const { id, app } = JSON.parse(line) as { id?: unknown; app?: unknown };
		if (typeof id !== "string" || typeof app !== "string") return undefined;

		return { id, app };
	} catch {
		// A torn line: the request is lost, not the run.
		return undefined;
	}
}

/** The interim marker of a request the run took and will act on once its startup is done. */
const QUEUED = { status: "queued" } as const;

/** How often a command waiting on a queued request checks that the run is still there. */
const QUEUED_LIVENESS_MS = 1000;

/** How a wait for a restart's answer ended. */
export interface RestartAnswer {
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
	try {
		for (;;) {
			const reply = read();
			if (reply) return { reply, queued, ended: "answered" };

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
		waker.close();
	}
}

/** A reply file, once there: read, and removed with its queued marker. */
function readReply<T>(path: string, marker: string): T | undefined {
	try {
		const reply = JSON.parse(readFileSync(path, "utf8")) as T;
		rmSync(path, { force: true });
		rmSync(marker, { force: true });
		return reply;
	} catch {
		// Not answered yet.
		return undefined;
	}
}

/** Ask the run to type `text` into `app`; the id its answer is filed under. */
export function requestSend(
	root: string,
	sessionId: string,
	app: string,
	text: string,
): string {
	const id = randomUUID();
	appendRequest(root, sessionId, "send", JSON.stringify({ id, app, text }));
	return id;
}

/**
 * The run's answer to one send: typed, or why not. `send` waits for it, so a
 * key that reached no app is an exit code rather than a line in the run's log.
 */
export type SendReply =
	{ delivered: true } | { delivered: false; reason: string };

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
	const path = join(dir, `${id}${suffix}`);

	try {
		mkdirSync(dir, { recursive: true });
		writeFileSync(`${path}.tmp`, JSON.stringify(reply));
		renameSync(`${path}.tmp`, path);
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
	const stop = watchRequests(
		root,
		sessionId,
		"send",
		(lines) => {
			for (const line of lines) {
				try {
					const { id, app, text } = JSON.parse(line) as {
						id?: unknown;
						app?: unknown;
						text?: unknown;
					};
					if (typeof app !== "string" || typeof text !== "string") continue;

					const refusal = send(app, text);
					if (typeof id !== "string") continue;

					const reply: SendReply =
						refusal === undefined
							? { delivered: true }
							: { delivered: false, reason: refusal };
					writeReply(root, sessionId, "send", id, reply);
				} catch {
					// A torn line: the request is lost, not the run.
				}
			}
		},
		// Always ready: a send the run cannot deliver is answered with why.
		() => true,
	);

	return () => {
		stop();
		rmSync(repliesDir(root, sessionId, "send"), {
			recursive: true,
			force: true,
		});
	};
}

/** The run's answer to send request `id`, or `undefined` when none came in time. */
export function awaitSendReply(
	root: string,
	sessionId: string,
	id: string,
	timeoutMs: number,
): Promise<SendReply | undefined> {
	return awaitReply(root, sessionId, "send", id, timeoutMs);
}

async function awaitReply<T>(
	root: string,
	sessionId: string,
	kind: RequestKind,
	id: string,
	timeoutMs: number,
): Promise<T | undefined> {
	const path = join(repliesDir(root, sessionId, kind), id);
	const deadline = Date.now() + timeoutMs;
	const waker = watchPaths([path]);
	try {
		for (;;) {
			try {
				const reply = JSON.parse(readFileSync(path, "utf8")) as T;
				rmSync(path, { force: true });
				return reply;
			} catch {
				// Not answered yet.
			}
			if (Date.now() >= deadline) return undefined;
			await waker.next(deadline);
		}
	} finally {
		waker.close();
	}
}
