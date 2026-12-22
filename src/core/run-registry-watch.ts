import { mkdirSync, watch } from "node:fs";
import { sameCheckoutPath } from "./canonical-path";
import { type Clock, WALL_CLOCK } from "./clock";
import {
	RUNS_FILENAME,
	type RunEntry,
	readAllRuns,
	runLivenessAsync,
} from "./run-registry";
import { getStateDir } from "./state-paths";

/**
 * Waiting on `runs.json`: wake when it is replaced, or after a fallback.
 *
 * Used by `wait`, `restart --wait` and `dev --detach` instead of polling, which
 * would ask `ps` for every live entry each time (a fork per poll on macOS).
 * The run rewrites `runs.json` by renaming a temp file over it, which
 * `fs.watch` on the state directory reports, so a reader that sleeps until
 * then sees a milestone within milliseconds of it landing.
 * The fallback tick is what notices what writes nothing: a run that died by
 * SIGKILL without patching its entry, and filesystems `fs.watch` cannot see.
 */

/** How long a watcher sleeps without a change before it reads anyway. */
export const REGISTRY_FALLBACK_MS = 2_000;

/** A file whose replacement wakes the waiter. */
export interface WatchedFile {
	dir: string;
	name: string;
}

/** Why {@link RegistryWaker.next} returned. */
type RegistryWake = "changed" | "fallback" | "deadline";

export interface RegistryWaker {
	/**
	 * Resolve when a watched file changes (or changed since the last call),
	 * {@link wake} is called, the fallback interval since the last fallback
	 * tick elapses, or at `until` (epoch ms), whichever comes first.
	 */
	next(until?: number): Promise<RegistryWake>;
	/** Wake the pending (or next) {@link next} as a change: a child exited, a signal. */
	wake(): void;
	close(): void;
}

/** The clock and file watcher a waker runs on; tests inject both. */
export interface RegistryWatchDeps extends Clock {
	/**
	 * Watch `dir`, calling `onEvent` with each event's filename (`undefined`
	 * when the platform gives none). Throws when the directory is unwatchable.
	 */
	watchDir: (
		dir: string,
		onEvent: (filename: string | undefined) => void,
	) => { close(): void };
}

const SYSTEM_REGISTRY_WATCH_DEPS: RegistryWatchDeps = {
	...WALL_CLOCK,
	watchDir: (dir, onEvent) => {
		mkdirSync(dir, { recursive: true });
		const watcher = watch(dir, { persistent: false }, (_event, filename) =>
			onEvent(filename ? String(filename) : undefined),
		);
		// An OS watcher that errors out is closed: the fallback still ticks.
		watcher.on("error", () => watcher.close());
		return watcher;
	},
};

/** `runs.json` in the state directory. */
export function runsFile(): WatchedFile {
	return { dir: getStateDir(), name: RUNS_FILENAME };
}

/** Wake on changes to `files` (one watcher per directory), or the fallback. */
export function watchRegistryFiles(
	files: readonly WatchedFile[],
	options: { fallbackMs: number },
	deps: RegistryWatchDeps = SYSTEM_REGISTRY_WATCH_DEPS,
): RegistryWaker {
	let changed = false;
	let resolvePending: ((wake: RegistryWake) => void) | undefined;
	let lastFallback = deps.now();

	const fire = (wake: RegistryWake) => {
		if (wake === "changed") changed = true;
		const resolve = resolvePending;
		resolvePending = undefined;
		resolve?.(wake);
	};

	const byDir = new Map<string, Set<string>>();
	for (const file of files) {
		const names = byDir.get(file.dir) ?? new Set<string>();
		names.add(file.name);
		byDir.set(file.dir, names);
	}
	const watchers: { close(): void }[] = [];
	for (const [dir, names] of byDir) {
		try {
			watchers.push(
				deps.watchDir(dir, (filename) => {
					if (filename === undefined || names.has(filename)) fire("changed");
				}),
			);
		} catch {
			// Unwatchable: the fallback tick still wakes the waiter.
		}
	}

	return {
		next(until = Number.POSITIVE_INFINITY) {
			const now = deps.now();
			const fallbackAt = lastFallback + options.fallbackMs;
			// A fallback also reads the latest file. A queued write must never
			// keep a busy machine from rechecking a dead run's liveness.
			if (fallbackAt <= now) {
				lastFallback = now;
				changed = false;
				return Promise.resolve("fallback");
			}
			if (until <= now) return Promise.resolve("deadline");
			if (changed) {
				changed = false;
				return Promise.resolve("changed");
			}
			const deadlineFirst = until < fallbackAt;
			return new Promise<RegistryWake>((resolve) => {
				const cancel = deps.setTimer(
					() => {
						if (!deadlineFirst) lastFallback = deps.now();
						fire(deadlineFirst ? "deadline" : "fallback");
					},
					(deadlineFirst ? until : fallbackAt) - now,
				);
				resolvePending = (wake) => {
					cancel();
					if (wake === "changed") changed = false;
					resolve(wake);
				};
			});
		},
		wake: () => fire("changed"),
		close() {
			for (const watcher of watchers) watcher.close();
			fire("deadline");
		},
	};
}

/**
 * This checkout's live runs, re-read each time `runs.json` changes: what
 * `wait` and `restart --wait` wait on.
 */
export interface CheckoutRunsWatch extends RegistryWaker {
	/**
	 * The checkout's live runs, as `findRunsByRoot` reads them. Asks `ps` only
	 * on the first read, after a fallback tick, or when an entry's process
	 * changed: a rewrite that only moved an app's status cannot have killed the
	 * run, and a run killed without a rewrite is the fallback's.
	 */
	read(): Promise<RunEntry[]>;
}

/** What an entry's liveness was read for: its process and lifecycle. */
function livenessKey(run: RunEntry): string {
	const { sessionId, pid, processIdentity = "", lifecycle } = run;
	return [sessionId, pid, processIdentity, lifecycle.state].join("\0");
}

export function watchCheckoutRuns(
	root: string,
	options: { fallbackMs: number },
	deps: RegistryWatchDeps = SYSTEM_REGISTRY_WATCH_DEPS,
): CheckoutRunsWatch {
	const waker = watchRegistryFiles([runsFile()], options, deps);
	let alive = new Map<string, boolean>();
	return {
		...waker,
		async read() {
			const runs = (await readAllRuns()).filter((run) =>
				sameCheckoutPath(run.root, root),
			);
			if (!runs.every((run) => alive.has(livenessKey(run)))) {
				const isAlive = await runLivenessAsync(runs);
				alive = new Map(runs.map((run) => [livenessKey(run), isAlive(run)]));
			}
			return runs.filter((run) => alive.get(livenessKey(run)));
		},
		async next(until) {
			const wake = await waker.next(until);
			if (wake === "fallback") alive.clear();
			return wake;
		},
	};
}
