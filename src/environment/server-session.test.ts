import { expect, it } from "bun:test";
import { resolveApps } from "../config/resolve";
import { abortableSleep } from "../core/deadline";
import { stopDevServers } from "../core/process/dev-servers";
import { RunOutput } from "../core/process/run-output";
import { type ServerSessionSource, startServerSession } from "./server-session";

function source(
	overrides: Partial<ServerSessionSource> = {},
): ServerSessionSource {
	return {
		root: import.meta.dir,
		ports: {},
		portMode: "offset",
		appEnv: () => ({}),
		runHook: async () => false,
		beforeApp: async () => {},
		onAppReady: async () => {},
		waitForHealth: async () => {},
		recordCapture: async () => [],
		afterWave: () => {},
		prepare: async () => {},
		...overrides,
	};
}

it("joins seed readiness before keeping an empty tunnel session open", async () => {
	const events: string[] = [];
	await startServerSession(
		source({
			prepare: async () => {
				events.push("tunnels");
			},
			onSeedReady: () => {
				events.push("seed ready");
			},
			runHook: async () => {
				throw new Error("Empty sessions do not run server hooks");
			},
		}),
		resolveApps({}),
		{
			seed: async () => {
				await Bun.sleep(10);
				events.push("seed end");
				return { status: "not-needed" };
			},
			onReady: () => {
				events.push("ready");
			},
			stayOpen: {
				output: new RunOutput({ terminals: "pipe" }),
				until: async () => {
					events.push("stay open");
				},
			},
		},
	);
	expect(events).toEqual([
		"tunnels",
		"seed end",
		"seed ready",
		"ready",
		"stay open",
	]);
});

it("cancels and drains the seed when preparation fails", async () => {
	const began = Promise.withResolvers<void>();
	let drained = false;
	await expect(
		startServerSession(
			source({
				prepare: async () => {
					await began.promise;
					throw new Error("build failed");
				},
			}),
			resolveApps({}),
			{
				seed: async (signal) => {
					began.resolve();
					try {
						await abortableSleep(60_000, signal);
						return { status: "not-needed" };
					} finally {
						await Bun.sleep(10);
						drained = true;
					}
				},
			},
		),
	).rejects.toThrow("build failed");
	expect(drained).toBe(true);
});

it("cancels preparation when the seed fails and never reports ready", async () => {
	const began = Promise.withResolvers<void>();
	let cancelled = false;
	let ready = false;
	await expect(
		startServerSession(
			source({
				prepare: async (signal) => {
					began.resolve();
					try {
						await abortableSleep(60_000, signal);
					} finally {
						cancelled = signal.aborted;
					}
				},
			}),
			resolveApps({}),
			{
				seed: async () => {
					await began.promise;
					throw new Error("seed failed");
				},
				onReady: () => {
					ready = true;
				},
			},
		),
	).rejects.toThrow("seed failed");
	expect(cancelled).toBe(true);
	expect(ready).toBe(false);
});

it("refuses a missing required secret before preparing or running beforeServers", async () => {
	const events: string[] = [];
	await expect(
		startServerSession(
			source({
				prepare: async () => {
					events.push("prepare");
				},
				runHook: async (hook) => {
					events.push(hook);
					return true;
				},
			}),
			resolveApps({
				api: {
					port: 1,
					devCommand: "exit 0",
					secrets: { required: ["BUNCARGO_TEST_REQUIRED_SECRET"] },
				},
			}),
			{},
		),
	).rejects.toThrow("api: BUNCARGO_TEST_REQUIRED_SECRET");
	expect(events).toEqual([]);
});

it("marks each app ready as its health check passes, not with its wave", async () => {
	const silent = "bun -e 'setInterval(() => {}, 60000)'";
	const output = new RunOutput({ terminals: "pipe" });
	const ready: string[] = [];
	const fastReady = Promise.withResolvers<void>();
	let midWave: Record<string, unknown> = {};
	const pids = await startServerSession(
		source({
			// `slow` answers only once `fast` is marked ready: a run that marks
			// the wave ready together never finishes it.
			waitForHealth: async (apps) => {
				if ("slow" in apps) await fastReady.promise;
			},
		}),
		resolveApps({
			fast: { port: 1, devCommand: silent },
			slow: { port: 2, devCommand: silent },
		}),
		{
			verbose: false,
			output,
			onAppPhase: (name, life) => {
				if (life.phase !== "ready") return;
				ready.push(name);
				if (name !== "fast") return;
				midWave = {
					fast: output.states.get("fast")?.state,
					slow: output.states.get("slow")?.state,
				};
				fastReady.resolve();
			},
		},
	);
	try {
		// The registry and the rows hear about `fast` while `slow` is still
		// being waited for.
		expect(midWave).toEqual({ fast: "ready", slow: "starting" });
		expect(ready).toEqual(["fast", "slow"]);
	} finally {
		await stopDevServers(pids);
	}
});

it("keeps propagating caller abort to stayOpen after an overlapping seed finishes", async () => {
	expect.assertions(1);
	const controller = new AbortController();
	const aborted = Promise.withResolvers<void>();

	await startServerSession(source(), resolveApps({}), {
		signal: controller.signal,
		seed: async () => ({ status: "not-needed" }),
		stayOpen: {
			output: new RunOutput({ terminals: "pipe" }),
			until: async (signal) => {
				signal.addEventListener("abort", () => aborted.resolve(), {
					once: true,
				});
				queueMicrotask(() => controller.abort());
				await aborted.promise;
				expect(signal.aborted).toBe(true);
			},
		},
	});
});
