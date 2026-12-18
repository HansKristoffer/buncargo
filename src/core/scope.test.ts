import { describe, expect, it } from "bun:test";
import { CancelledError } from "./errors";
import {
	acquireChecked,
	KeyedSerializer,
	ResourceScope,
	type ScopeExit,
	startBackgroundTask,
	withScope,
} from "./scope";

describe("ResourceScope & withScope", () => {
	it("runs finalizers in LIFO order and passes ok exit on success", async () => {
		const events: string[] = [];
		const result = await withScope(async (scope) => {
			scope.defer((exit) => {
				events.push(`first:${exit.ok}`);
			});
			scope.use("handle", (value, exit) => {
				events.push(`second:${value}:${exit.ok}`);
			});
			scope.onFailure(() => {
				events.push("rollback-should-not-run");
			});
			return 42;
		});

		expect(result).toBe(42);
		expect(events).toEqual(["second:handle:true", "first:true"]);
	});

	it("runs rollback and unconditional finalizers with classified failure exit", async () => {
		const seen: ScopeExit[] = [];
		const rollbacks: string[] = [];

		await expect(
			withScope(async (scope) => {
				scope.defer((exit) => {
					seen.push(exit);
				});
				scope.onFailure((_error, outcome) => {
					rollbacks.push(outcome);
				});
				throw new CancelledError("stop now");
			}),
		).rejects.toThrow("stop now");

		expect(rollbacks).toEqual(["interrupted"]);
		expect(seen).toHaveLength(1);
		expect(seen[0]?.ok).toBe(false);
		if (seen[0] && !seen[0].ok) {
			expect(seen[0].outcome).toBe("interrupted");
		}
	});

	it("runs every finalizer even when one throws and preserves the root error", async () => {
		const order: string[] = [];
		let caught: unknown;

		try {
			await withScope(async (scope) => {
				scope.defer(() => {
					order.push("first");
				});
				scope.defer(() => {
					order.push("second-throws");
					throw new Error("cleanup boom");
				});
				scope.defer(() => {
					order.push("third");
				});
				throw new Error("root boom");
			});
		} catch (error) {
			caught = error;
		}

		expect(order).toEqual(["third", "second-throws", "first"]);
		expect(caught).toBeInstanceOf(AggregateError);
		const agg = caught as AggregateError;
		expect(agg.message).toBe("Operation and cleanup failed");
		expect((agg.errors[0] as Error).message).toBe("root boom");
		expect((agg.errors[1] as Error).message).toBe("cleanup boom");
	});

	it("routes cleanup errors to onCleanupError without masking the root error", async () => {
		const cleanupErrors: string[] = [];

		await expect(
			withScope(
				async (scope) => {
					scope.defer(() => {
						throw new Error("cleanup 1");
					});
					scope.defer(() => {
						throw new Error("cleanup 2");
					});
					throw new Error("primary");
				},
				{
					onCleanupError: (error) => {
						cleanupErrors.push((error as Error).message);
					},
				},
			),
		).rejects.toThrow("primary");

		expect(cleanupErrors).toEqual(["cleanup 2", "cleanup 1"]);
	});

	it("supports parallel finalizer groups inside LIFO ordering", async () => {
		const events: string[] = [];
		const gate = Promise.withResolvers<void>();

		await withScope(async (scope) => {
			scope.defer(() => {
				events.push("outer");
			});
			scope.deferParallel([
				async () => {
					await gate.promise;
					events.push("parallel-a");
				},
				async () => {
					events.push("parallel-b");
					gate.resolve();
				},
			]);
			scope.defer(() => {
				events.push("inner");
			});
		});

		expect(events).toEqual(["inner", "parallel-b", "parallel-a", "outer"]);
	});

	it("rejects registering deferParallel on a closed scope", async () => {
		const scope = new ResourceScope();
		await scope.close();
		expect(() => scope.deferParallel([])).toThrow(
			"Cannot register cleanup on a closed ResourceScope",
		);
	});

	it("transfers ownership via move() without closing moved resources early", async () => {
		const events: string[] = [];
		let handedOff: ResourceScope | undefined;

		await withScope(async (boot) => {
			boot.defer(() => {
				events.push("resource-a");
			});
			boot.defer(() => {
				events.push("resource-b");
			});
			handedOff = boot.move();
		});

		expect(events).toEqual([]);
		await handedOff?.close();
		expect(events).toEqual(["resource-b", "resource-a"]);
		// Closing twice is a no-op.
		await handedOff?.close();
		expect(events).toEqual(["resource-b", "resource-a"]);
	});
});

describe("startBackgroundTask & scope.fork", () => {
	it("cancels and awaits settlement when interrupted or when its scope closes", async () => {
		const drained = Promise.withResolvers<void>();
		let cleanupDone = false;

		await withScope(async (scope) => {
			scope.fork(async (signal) => {
				await new Promise<void>((resolve) => {
					signal.addEventListener(
						"abort",
						() => {
							void Promise.resolve().then(() => {
								cleanupDone = true;
								drained.resolve();
								resolve();
							});
						},
						{ once: true },
					);
				});
			});
		});

		expect(cleanupDone).toBe(true);
		await drained.promise;
	});

	it("aborts its signal on failure when abortOnFailure is enabled", async () => {
		const task = startBackgroundTask(
			async () => {
				throw new Error("seed broke");
			},
			{ abortOnFailure: true },
		);

		await expect(task.promise).rejects.toThrow("seed broke");
		expect(task.signal.aborted).toBe(true);
		expect((task.signal.reason as Error).message).toBe("seed broke");
	});
});

describe("acquireChecked", () => {
	it("releases an acquired resource if the signal aborts mid-acquisition", async () => {
		const controller = new AbortController();
		const released: string[] = [];

		await expect(
			acquireChecked(
				controller.signal,
				async () => {
					controller.abort(new CancelledError("stop"));
					return "tunnel-1";
				},
				(resource) => {
					released.push(resource);
				},
			),
		).rejects.toThrow("stop");

		expect(released).toEqual(["tunnel-1"]);
	});

	it("wraps pre-aborted non-Error reasons as CancelledError without calling acquire", async () => {
		const controller = new AbortController();
		controller.abort("already stopped");
		let acquired = false;

		await expect(
			acquireChecked(
				controller.signal,
				async () => {
					acquired = true;
					return "unused";
				},
				() => {},
			),
		).rejects.toBeInstanceOf(CancelledError);
		expect(acquired).toBe(false);
	});
});

describe("KeyedSerializer", () => {
	it("serializes per key, coalesces burst follow-ups, and drains cleanly", async () => {
		const serializer = new KeyedSerializer<string, number>();
		const gate = Promise.withResolvers<void>();
		const log: string[] = [];
		let count = 0;

		const first = serializer.run("api", async () => {
			log.push("start-1");
			await gate.promise;
			log.push("end-1");
			return ++count;
		});
		// Two coalesced requests arriving while `first` runs collapse into one follow-up.
		const secondA = serializer.runCoalesced("api", async () => {
			log.push("run-2");
			return ++count;
		});
		const secondB = serializer.runCoalesced("api", async () => {
			log.push("should-not-run");
			return ++count;
		});
		// A distinct key runs concurrently without waiting on `api`.
		const web = serializer.run("web", async () => {
			log.push("web");
			return 99;
		});

		expect(secondA).toBe(secondB);
		expect(await web).toBe(99);
		expect(log).toEqual(["start-1", "web"]);

		gate.resolve();
		expect(await first).toBe(1);
		expect(await secondA).toBe(2);
		await serializer.drain();
		expect(log).toEqual(["start-1", "web", "end-1", "run-2"]);
	});
});
