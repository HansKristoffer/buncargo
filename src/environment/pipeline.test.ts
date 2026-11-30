import { expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveApps } from "../config/resolve";
import type { ContainerRuntimeAdapter } from "../container-runtime";
import { RunOutput } from "../core/process/run-output";
import type { RunSeedEntry } from "../core/run-registry";
import type { ResolvedApp, SeedOutcome } from "../types";
import type { DevEnvVarsApi } from "./env-vars";
import {
	type AppPipelineDeps,
	createAppPipeline,
	type Prepared,
} from "./pipeline";
import { createServerHookRunner } from "./servers";

type HookContext = Parameters<typeof createServerHookRunner>[0];

const vars = {
	getHookContext: (signal?: AbortSignal) => ({ signal }),
} as unknown as DevEnvVarsApi;

/** A pipeline over a context that holds only what the test sets: its hooks and checkout. */
function pipelineFor(
	ctx: HookContext,
	root = "/",
	seed: Pick<AppPipelineDeps, "runSeed" | "seedCommand"> = {
		runSeed: async () => ({ status: "not-configured" }),
		seedCommand: undefined,
	},
	recordSeed: (seed: RunSeedEntry) => void = () => {},
) {
	const deps: AppPipelineDeps = {
		root,
		ports: {},
		projectName: "test-hooks",
		unsetEnv: undefined,
		egressGuard: undefined,
		setEgressProxy: async () => {},
		primeGuardedNodeVersion: async () => {},
		runtime: () => ({}) as ContainerRuntimeAdapter,
		appEnv: () => ({}),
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
	const claimed = await pipeline.claimApps(prepared(resolveApps({})));
	await expect(
		pipeline.spawn(claimed, { signal: controller.signal }),
	).rejects.toThrow("cancel before hook");
	expect(seen?.aborted).toBe(true);
});

it("cleans up spawned servers when the afterServers hook fails", async () => {
	const root = await mkdtemp(join(tmpdir(), "buncargo-hook-failure-"));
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
					const deadline = performance.now() + 3000;
					while (
						!(await Bun.file(marker).exists()) &&
						performance.now() < deadline
					)
						await Bun.sleep(20);
					throw new Error("after hook failed");
				},
			},
		},
	};
	try {
		const pipeline = pipelineFor(ctx, root);
		const claimed = await pipeline.claimApps(prepared(apps));
		await expect(pipeline.spawn(claimed)).rejects.toThrow("after hook failed");
		const pid = Number(await Bun.file(marker).text());
		expect(() => process.kill(pid, 0)).toThrow();
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

// Firebase's emulators without `persist` came back empty from a restart, and
// the run went on with no data until someone ran the seed by hand.
it("reruns the seed once a restarted app it seeds is ready again", async () => {
	const root = await mkdtemp(join(tmpdir(), "buncargo-reseed-"));
	const apps = resolveApps({
		firebase: {
			kind: "worker",
			devCommand: "bun -e 'setInterval(() => {}, 1000)'",
			ephemeralData: true,
		},
	});
	const seeds: boolean[] = [];
	let seeded = Promise.withResolvers<void>();
	const runSeed = async ({ force = false }): Promise<SeedOutcome> => {
		seeds.push(force);
		seeded.resolve();
		seeded = Promise.withResolvers<void>();
		return { status: "not-needed" };
	};
	const controller = new AbortController();
	const output = new RunOutput({ terminals: "pipe" });
	try {
		const pipeline = pipelineFor({ config: {} }, root, {
			runSeed,
			seedCommand: "pnpm -s seed",
		});
		const claimed = await pipeline.claimApps({
			...prepared(apps),
			seed: {
				kind: "after-apps",
				apps: ["firebase"],
				beforeOtherApps: false,
				force: false,
			},
		});
		const ready = Promise.withResolvers<void>();
		const run = pipeline.spawn(claimed, {
			signal: controller.signal,
			output,
			waitForExit: true,
			reseedAfterRestart: ["firebase"],
			onReady: () => ready.resolve(),
		});
		await ready.promise;
		const rerun = seeded.promise;
		expect(await output.controls?.restart("firebase")).toBe(true);
		await rerun;
		// Ending the run is the test's own abort, not what it checks.
		controller.abort();
		await run.catch(() => {});
		// The run's own seed, then the rerun, forced past `seed.check`.
		expect(seeds).toEqual([false, true]);
	} finally {
		controller.abort();
		output.dispose();
		await rm(root, { recursive: true, force: true });
	}
});

// Kanpla: `dev --detach` returned before its `seed.afterApps` seed, and a
// `restart firebase` right after took the emulators down under it. The seed
// failed, and a failed first seed ended the run.
it("cancels a seed a restart of its app interrupts, and reruns it once the app is ready", async () => {
	const root = await mkdtemp(join(tmpdir(), "buncargo-reseed-race-"));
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
			{ runSeed, seedCommand: "pnpm -s seed" },
			(seed) => recorded.push(`${seed.status} ${seed.rerunAfter ?? ""}`),
		);
		const claimed = await pipeline.claimApps({
			...prepared(apps),
			seed: {
				kind: "after-apps",
				apps: ["firebase"],
				beforeOtherApps: false,
				force: false,
			},
		});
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
		await rm(root, { recursive: true, force: true });
	}
});
