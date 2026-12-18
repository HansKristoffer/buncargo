import { abortError } from "./deadline";
import {
	CancelledError,
	classifyErrorOutcome,
	type ErrorOutcome,
} from "./errors";

/**
 * Structured resource scopes, backpressured background tasks, and per-key
 * async serialization — plain-TypeScript adaptations of Effect's `Scope`,
 * `Exit`, `Fiber` interruption backpressure, and `FiberMap`.
 *
 * Keeps cleanup LIFO, runs every finalizer even when an earlier one fails,
 * never masks an original error with a cleanup failure, and supports
 * ownership handoff (`move`) for library `start()` sessions.
 */

/** Outcome passed to every {@link ResourceScope} finalizer as it closes. */
export type ScopeExit =
	| { readonly ok: true }
	| {
			readonly ok: false;
			readonly outcome: ErrorOutcome;
			readonly error: unknown;
	  };

/** A cleanup action registered on a {@link ResourceScope}. */
type ScopeFinalizer = (exit: ScopeExit) => void | Promise<void>;

/** Build a failed {@link ScopeExit} using buncargo's three-way error taxonomy. */
export function scopeFailure(error: unknown, signal?: AbortSignal): ScopeExit {
	return {
		ok: false,
		outcome: classifyErrorOutcome(error, signal),
		error,
	};
}

/**
 * A handle to background work bound to a cancellation signal.
 *
 * Unlike a raw Promise + AbortController pair, {@link interrupt} provides
 * backpressured cancellation: it aborts the task and waits for its cleanup
 * to drain before resolving.
 */
export interface BackgroundTask<T = void> {
	readonly promise: Promise<T>;
	/**
	 * Aborted on {@link cancel}, {@link interrupt}, parent abort while running,
	 * or (when configured) task failure. Detaches from `parent` once the task
	 * settles so long-lived callers outliving the task should compose
	 * `anySignal(parent, task.signal)`.
	 */
	readonly signal: AbortSignal;
	/** Request cancellation without waiting for settlement; no-op once settled. */
	cancel(reason?: unknown): void;
	/** Resolves once the task finishes (whether it succeeded, failed, or was cancelled). */
	settled(): Promise<void>;
	/** Cancel if still running and wait for the task to drain completely. */
	interrupt(reason?: unknown): Promise<void>;
}

interface BackgroundTaskOptions {
	/** Parent signal whose abort propagates to this task. */
	parent?: AbortSignal;
	/**
	 * When true, a rejection from the task also aborts its own `signal` so
	 * sibling work linked to it cancels immediately (e.g. an overlapping seed).
	 */
	abortOnFailure?: boolean;
}

/**
 * Launch background work with structured parent-signal linkage, unhandled
 * rejection suppression, and backpressured {@link BackgroundTask.interrupt}.
 */
export function startBackgroundTask<T = void>(
	work: (signal: AbortSignal) => Promise<T>,
	options: BackgroundTaskOptions = {},
): BackgroundTask<T> {
	const { parent, abortOnFailure = false } = options;
	const controller = new AbortController();
	let isSettled = false;

	const onParentAbort = () => controller.abort(abortError(parent));
	if (parent?.aborted) onParentAbort();
	else parent?.addEventListener("abort", onParentAbort, { once: true });

	const promise = Promise.resolve()
		.then(() => work(controller.signal))
		.catch((error: unknown) => {
			if (abortOnFailure && !controller.signal.aborted) {
				controller.abort(error);
			}
			throw error;
		})
		.finally(() => {
			isSettled = true;
			parent?.removeEventListener("abort", onParentAbort);
		});
	// Background tasks may fail before a caller joins them; suppress unhandled
	// rejection noise while preserving rejection for anyone awaiting `promise`.
	void promise.catch(() => {});

	const cancel = (reason?: unknown) => {
		if (isSettled || controller.signal.aborted) return;
		controller.abort(reason ?? new CancelledError("Background task cancelled"));
	};
	const settled = async (): Promise<void> => {
		await Promise.allSettled([promise]);
	};

	return {
		promise,
		signal: controller.signal,
		cancel,
		settled,
		interrupt: async (reason?: unknown) => {
			cancel(reason);
			await settled();
		},
	};
}

/**
 * Acquire a resource and immediately release it if `signal` aborted while
 * acquisition was in flight, preventing leaked handles on cancellation races.
 */
export async function acquireChecked<T>(
	signal: AbortSignal | undefined,
	acquire: () => Promise<T>,
	release: (resource: T) => void | Promise<void>,
): Promise<T> {
	if (signal?.aborted) throw abortError(signal);
	const resource = await acquire();
	if (signal?.aborted) {
		await release(resource);
		throw abortError(signal);
	}
	return resource;
}

interface CloseScopeOptions {
	/**
	 * Handle each finalizer error instead of throwing it from {@link ResourceScope.close}.
	 * Useful for CLI teardown where cleanup errors are reported as warnings.
	 */
	onError?: (error: unknown) => void;
}

/**
 * LIFO cleanup scope for resources and background tasks.
 *
 * Finalizers receive the closing {@link ScopeExit}, so rollback-only cleanup
 * (`onFailure`) and unconditional release (`defer`) live in one stack.
 * {@link move} transfers ownership out of a boot scope into a long-lived
 * session on success while letting failures roll back everything acquired.
 */
export class ResourceScope {
	private finalizers: ScopeFinalizer[] = [];
	private closed = false;
	private closing?: Promise<void>;

	private assertOpen(): void {
		if (this.closed) {
			throw new Error("Cannot register cleanup on a closed ResourceScope");
		}
	}

	/** Register a finalizer to run in reverse (LIFO) order on {@link close}. */
	defer(finalizer: ScopeFinalizer): void {
		this.assertOpen();
		this.finalizers.push(finalizer);
	}

	/** Register a rollback finalizer that runs only when closing on failure/interruption. */
	onFailure(
		finalizer: (error: unknown, outcome: ErrorOutcome) => void | Promise<void>,
	): void {
		this.defer((exit) => {
			if (!exit.ok) return finalizer(exit.error, exit.outcome);
		});
	}

	/**
	 * Register a group of finalizers that run concurrently with each other at
	 * this LIFO position, collecting every failure without skipping siblings.
	 */
	deferParallel(finalizers: readonly ScopeFinalizer[]): void {
		this.assertOpen();
		const group = [...finalizers];
		if (group.length === 0) return;
		this.defer(async (exit) => {
			const results = await Promise.allSettled(
				group.map((finalizer) => Promise.resolve().then(() => finalizer(exit))),
			);
			const errors = results.flatMap((result) =>
				result.status === "rejected" ? [result.reason] : [],
			);
			if (errors.length === 1) throw errors[0];
			if (errors.length > 1) {
				throw new AggregateError(errors, "Parallel cleanup failed");
			}
		});
	}

	/** Attach `release` to `resource` and return `resource`. */
	use<T>(
		resource: T,
		release: (resource: T, exit: ScopeExit) => void | Promise<void>,
	): T {
		this.defer((exit) => release(resource, exit));
		return resource;
	}

	/**
	 * Start a {@link BackgroundTask} bound to this scope: closing the scope
	 * cancels the task and waits for it to drain before earlier finalizers run.
	 */
	fork<T = void>(
		work: (signal: AbortSignal) => Promise<T>,
		options: BackgroundTaskOptions = {},
	): BackgroundTask<T> {
		this.assertOpen();
		const task = startBackgroundTask(work, options);
		this.defer((exit) => task.interrupt(exit.ok ? undefined : exit.error));
		return task;
	}

	/**
	 * Transfer every registered finalizer into a new scope and empty this one,
	 * so closing this scope becomes a no-op (ownership handoff on boot success).
	 */
	move(): ResourceScope {
		this.assertOpen();
		const next = new ResourceScope();
		next.finalizers = this.finalizers;
		this.finalizers = [];
		return next;
	}

	/**
	 * Close the scope idempotently, running all finalizers in reverse order.
	 * Every finalizer runs even if an earlier one throws.
	 */
	close(
		exit: ScopeExit = { ok: true },
		options: CloseScopeOptions = {},
	): Promise<void> {
		this.closed = true;
		this.closing ??= this.runFinalizers(exit, options);
		return this.closing;
	}

	private async runFinalizers(
		exit: ScopeExit,
		options: CloseScopeOptions,
	): Promise<void> {
		const pending = this.finalizers.splice(0).reverse();
		const errors: unknown[] = [];
		for (const finalizer of pending) {
			try {
				await finalizer(exit);
			} catch (error) {
				if (options.onError) options.onError(error);
				else errors.push(error);
			}
		}

		if (errors.length === 1) throw errors[0];
		if (errors.length > 1) {
			throw new AggregateError(errors, "Cleanup failed");
		}
	}
}

interface WithScopeOptions {
	signal?: AbortSignal;
	/** Report cleanup errors out-of-band so they never override the body result/error. */
	onCleanupError?: (error: unknown) => void;
}

/**
 * Run `body` with a {@link ResourceScope} that closes automatically on return
 * or throw. A cleanup failure never masks an original failure from `body`.
 */
export async function withScope<T>(
	body: (scope: ResourceScope) => Promise<T>,
	options: WithScopeOptions = {},
): Promise<T> {
	const scope = new ResourceScope();
	let value: T;
	try {
		value = await body(scope);
	} catch (error) {
		try {
			await scope.close(scopeFailure(error, options.signal), {
				onError: options.onCleanupError,
			});
		} catch (cleanupError) {
			throw new AggregateError(
				[error, cleanupError],
				"Operation and cleanup failed",
			);
		}
		throw error;
	}

	await scope.close({ ok: true }, { onError: options.onCleanupError });
	return value;
}

/**
 * Per-key async serializer with optional single-queued coalescing.
 *
 * Operations under the same key run one after another without a failed run
 * poisoning the chain; {@link runCoalesced} collapses bursts arriving while
 * one operation is already in flight into at most one follow-up.
 */
export class KeyedSerializer<K = string, TCoalesced = unknown> {
	private readonly running = new Map<K, Promise<unknown>>();
	private readonly queued = new Map<K, Promise<TCoalesced>>();
	private readonly active = new Set<Promise<unknown>>();

	/** Run `op` for `key` once any in-flight operation for `key` settles. */
	run<T>(key: K, op: () => Promise<T>): Promise<T> {
		const previous = this.running.get(key) ?? Promise.resolve();
		const operation = previous.catch(() => {}).then(op);
		this.running.set(key, operation);
		this.active.add(operation);

		void operation
			.finally(() => {
				if (this.running.get(key) === operation) this.running.delete(key);
				this.active.delete(operation);
			})
			.catch(() => {});

		return operation;
	}

	/**
	 * Queue at most one follow-up operation for `key`. Callers arriving while
	 * that follow-up is still waiting its turn share its promise.
	 */
	runCoalesced(key: K, op: () => Promise<TCoalesced>): Promise<TCoalesced> {
		const waiting = this.queued.get(key);
		if (waiting) return waiting;

		const operation = this.run(key, () => {
			this.queued.delete(key);
			return op();
		});
		this.queued.set(key, operation);
		return operation;
	}

	/** Wait for every in-flight and queued operation across all keys to settle. */
	async drain(): Promise<void> {
		while (this.active.size > 0) {
			await Promise.allSettled([...this.active]);
		}
	}
}
