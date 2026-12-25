import { expect, it } from "bun:test";
import { join } from "node:path";
import { resolveApps } from "../config/resolve";
import type { ContainerRuntimeAdapter } from "../container-runtime";
import { RunOutput } from "../core/process/run-output";
import type { RunSeedEntry } from "../core/run-registry";
import { startBackgroundTask } from "../core/scope";
import { until, useTempDirs } from "../core/test-env.testing";
import type { ResolvedApp, SeedOutcome } from "../types";
import { libraryLeasePolicy } from "./app-leases";
import type { DevEnvVarsApi } from "./env-vars";
import {
	type AppPipelineDeps,
	createAppPipeline,
	type LateStart,
	type Prepared,
} from "./pipeline";
import { createServerHookRunner } from "./servers";

type HookContext = Parameters<typeof createServerHookRunner>[0];

const tempDir = useTempDirs();

const vars = {
	getHookContext: (signal?: AbortSignal) => ({ signal }),
} as unknown as DevEnvVarsApi;

/** What a pipeline without services, integrations or tasks is given. */
const noIntegrations = {
	ports: {},
	portMode: () => "offset",
	apps: {},
	primeGuardedNodeVersion: async () => {},
	runtime: () => ({}) as ContainerRuntimeAdapter,
	appEnv: () => ({}),
	buildTaskEnv: async () => ({}),
	beforeApp: async () => {},
	onAppReady: async () => {},
} satisfies Partial<AppPipelineDeps>;

/** A pipeline over a context that holds only what the test sets: its hooks and checkout. */
function pipelineFor(
	ctx: HookContext,
	root = "/",
	seed: Pick<AppPipelineDeps, "runSeed" | "config"> = {
		runSeed: async () => ({ status: "not-configured" }),
		config: {},
	},
	recordSeed: (seed: RunSeedEntry) => void = () => {},
) {
	const deps: AppPipelineDeps = {
		...noIntegrations,
		root,
		projectName: "test-hooks",
		egressProxy: () => undefined,
		setEgressProxy: async () => {},
		runHook: createServerHookRunner(ctx, vars),
		waitForHealth: async () => {},
		recordCapture: async () => [],
		renderGeneratedFiles: () => [],
		...seed,
		claim: {
			claimApps: async (apps: Record<string, ResolvedApp>) => ({
				apps,
				skipped: [],
			}),
			appEvents: {},
			abandonApps: async () => {},
			flushPatches: async () => {},
			recordSeed: async (seed) => recordSeed(seed),
		},
		ensureWatchdog: () => {},
		ownedServerPids: {},
	};
	return createAppPipeline(deps);
}

function prepared(apps: Record<string, ResolvedApp>): Prepared {
	return {
		selection: { appNames: Object.keys(apps), requiredServiceKeys: [] },
		apps,
		hasServices: false,
		productionBuild: false,
		verbose: false,
		watchdog: false,
		seed: { kind: "none" },
	};
}

it("cancels an uncooperative beforeServers hook before spawning", async () => {
	const controller = new AbortController();
	let seen: AbortSignal | undefined;
	const ctx = {
		config: {
			hooks: {
				beforeServers: async (context: { signal?: AbortSignal }) => {
					seen = context.signal;
					controller.abort(new Error("cancel before hook"));
					return new Promise<void>(() => {});
				},
			},
		},
	};
	const pipeline = pipelineFor(ctx);
	const claimed = await pipeline.claimApps(prepared(resolveApps({})), {});
	await expect(
		pipeline.spawn(claimed, { signal: controller.signal }),
	).rejects.toThrow("cancel before hook");
	expect(seen?.aborted).toBe(true);
});

it("cleans up spawned servers when the afterServers hook fails", async () => {
	const root = tempDir("buncargo-hook-failure-");
	const marker = join(root, "pid");
	await Bun.write(
		join(root, "app.ts"),
		`await Bun.write(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => {}, 1000);`,
	);
	const apps = resolveApps({
		app: { port: 1, devCommand: "bun app.ts", healthEndpoint: false },
	});
	const ctx = {
		config: {
			hooks: {
				afterServers: async () => {
					await until(() => Bun.file(marker).exists(), {
						what: "the app's pid file",
						timeoutMs: 3000,
					});
					throw new Error("after hook failed");
				},
			},
		},
	};
	const pipeline = pipelineFor(ctx, root);
	const claimed = await pipeline.claimApps(prepared(apps), {});
	await expect(pipeline.spawn(claimed)).rejects.toThrow("after hook failed");
	const pid = Number(await Bun.file(marker).text());
	expect(() => process.kill(pid, 0)).toThrow();
});

// Kanpla: `dev --detach` returned before its `seed.afterApps` seed, and a
// `restart firebase` right after took the emulators down under it. The seed
// failed, and a failed first seed ended the run.
it("cancels a seed a restart of its app interrupts, and reruns it once the app is ready", async () => {
	const root = tempDir("buncargo-reseed-race-");
	const apps = resolveApps({
		firebase: {
			kind: "worker",
			devCommand: "bun -e 'setInterval(() => {}, 1000)'",
			ephemeralData: true,
		},
	});
	const seeds: { force: boolean; signal: AbortSignal }[] = [];
	let seeding = Promise.withResolvers<void>();
	const recorded: string[] = [];
	// The first seed runs until it is stopped, or fails once firebase goes
	// down under it, as one against the emulators does; a later one succeeds.
	const restarted = Promise.withResolvers<void>();
	const runSeed = async ({
		force = false,
		signal,
	}: {
		force?: boolean;
		signal?: AbortSignal;
	}): Promise<SeedOutcome> => {
		if (!signal) throw new Error("the seed has no signal");
		seeds.push({ force, signal });
		seeding.resolve();
		seeding = Promise.withResolvers<void>();
		if (seeds.length > 1) return { status: "succeeded", result: ok };
		await Promise.race([
			restarted.promise,
			new Promise((resolve) =>
				signal.addEventListener("abort", resolve, { once: true }),
			),
		]);
		return {
			status: "failed",
			result: { exitCode: 1, stdout: "", stderr: "ECONNREFUSED" },
			command: "pnpm -s seed",
			tail: [],
		};
	};
	const ok = { exitCode: 0, stdout: "", stderr: "" };
	const controller = new AbortController();
	const output = new RunOutput({ terminals: "pipe" });
	try {
		const pipeline = pipelineFor(
			{ config: {} },
			root,
			{ runSeed, config: { seed: { command: "pnpm -s seed" } } },
			(seed) => recorded.push(`${seed.status} ${seed.rerunAfter ?? ""}`),
		);
		const claimed = await pipeline.claimApps(
			{
				...prepared(apps),
				seed: {
					kind: "after-apps",
					apps: ["firebase"],
					beforeOtherApps: false,
					force: false,
				},
			},
			{},
		);
		const ready = Promise.withResolvers<void>();
		const run = pipeline.spawn(claimed, {
			signal: controller.signal,
			output,
			waitForExit: true,
			reseedAfterRestart: ["firebase"],
			onReady: () => ready.resolve(),
		});
		const ended = run.then(
			() => "ended",
			(error: unknown) => `ended: ${error}`,
		);

		const firstSeed = seeding.promise;
		await firstSeed;
		const rerun = seeding.promise;
		expect(await output.controls?.restart("firebase")).toBe(true);
		restarted.resolve();
		await Promise.race([rerun, ended]);
		await Promise.race([ready.promise, ended]);
		expect(await Promise.race([ended, Promise.resolve("alive")])).toBe("alive");

		// The interrupted seed, stopped by its restart; then one rerun, forced.
		expect(seeds.map((seed) => seed.force)).toEqual([false, true]);
		expect(seeds[0]?.signal.aborted).toBe(true);
		expect(recorded).toEqual([
			"running ",
			"running firebase",
			"succeeded firebase",
		]);
		controller.abort();
		await run.catch(() => {});
		expect(seeds).toHaveLength(2);
	} finally {
		controller.abort();
		output.dispose();
	}
});

it("stops containers still coming up when the egress proxy does not start", async () => {
	const servicesReady = startBackgroundTask(
		(signal) =>
			new Promise<void>((_, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason));
			}),
	);
	const apps = resolveApps({ web: { port: 1, devCommand: "exit 0" } });
	const egressGuard = {
		enabled: true,
		mode: "block",
		allowHostsOf: [],
		get allow(): never {
			throw new Error("no egress proxy");
		},
	} as const;
	const pipeline = pipelineFor({ config: {} }, "/", {
		runSeed: async () => ({ status: "not-configured" }),
		config: { egressGuard },
	});
	const claimed = await pipeline.claimApps(
		{ ...prepared(apps), servicesReady },
		{},
	);

	await expect(pipeline.spawn(claimed)).rejects.toThrow("no egress proxy");
	expect(servicesReady.signal.aborted).toBe(true);
});

it("closes an egress proxy started by a late-started app when the supervised session ends", async () => {
	const root = tempDir("buncargo-late-egress-");
	const apps = resolveApps({
		open: {
			kind: "worker",
			devCommand: "bun -e 'setInterval(() => {}, 60000)'",
		},
		guarded: {
			kind: "worker",
			devCommand: "bun -e 'setInterval(() => {}, 60000)'",
		},
	});
	const proxyEvents: string[] = [];
	let activeProxy: Awaited<Parameters<AppPipelineDeps["setEgressProxy"]>[0]>;
	const pipeline = createAppPipeline({
		...noIntegrations,
		root,
		projectName: "test-late-egress",
		config: {
			egressGuard: {
				enabled: true,
				mode: "block",
				apps: ["guarded"],
				allow: [],
				allowHostsOf: [],
			},
		},
		egressProxy: () => activeProxy,
		setEgressProxy: async (proxy) => {
			if (proxy) {
				proxyEvents.push("started");
				activeProxy = proxy;
			} else {
				proxyEvents.push("closed");
				await activeProxy?.close();
				activeProxy = undefined;
			}
		},
		runHook: createServerHookRunner({ config: {} }, vars),
		waitForHealth: async () => {},
		recordCapture: async () => [],
		renderGeneratedFiles: () => [],
		runSeed: async () => ({ status: "not-configured" }),
		claim: {
			claimApps: async (selected) => ({ apps: selected, skipped: [] }),
			appEvents: {},
			abandonApps: async () => {},
			flushPatches: async () => {},
			recordSeed: async () => {},
		},
		ensureWatchdog: () => {},
		ownedServerPids: {},
	});

	const claimed = await pipeline.claimApps(prepared({ open: apps.open }), {});
	const controller = new AbortController();
	const output = new RunOutput({ terminals: "pipe" });
	const lateReady = Promise.withResolvers<LateStart>();
	try {
		const run = pipeline.spawn(claimed, {
			signal: controller.signal,
			output,
			waitForExit: true,
			onLateStart: (start) => lateReady.resolve(start),
		});

		const startLate = await lateReady.promise;
		expect(proxyEvents).toEqual([]);
		const res = await startLate(
			{ guarded: apps.guarded },
			{ leasePolicy: libraryLeasePolicy, signal: controller.signal },
		);
		expect(res).toEqual({ status: "started", apps: ["guarded"] });
		expect(proxyEvents).toEqual(["started"]);

		controller.abort();
		await run.catch(() => {});
		expect(proxyEvents).toEqual(["started", "closed"]);
	} finally {
		controller.abort();
		await activeProxy?.close();
		output.dispose();
	}
});
