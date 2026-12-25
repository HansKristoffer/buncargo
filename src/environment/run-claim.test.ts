import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { resolveApp, resolveServices } from "../config/resolve";
import { readLeases } from "../core/leases";
import {
	type AppEvent,
	AppFailure,
	type AppLife,
	initialLife,
	transition,
} from "../core/process/app-lifecycle";
import { flushRunPatches, type RunSource } from "../core/run-publish";
import {
	findRunsByRoot,
	loadRuns,
	patchRun,
	type RunEntry,
	type RunHold,
} from "../core/run-registry";
import { until, useTempHome } from "../core/test-env.testing";
import { libraryLeasePolicy } from "./app-leases";
import { createDevEnvironment } from "./create-dev-environment";
import { createRunClaimApi, type RunClaimContext } from "./run-claim";

/** How a library start claims its apps: no reused ones, no services listed. */
const appsOnly = {
	policy: libraryLeasePolicy,
	serviceNames: [],
	production: false,
	seedPlanned: false,
};

const home = useTempHome();

/** Walk an app through its lifecycle as the spawner does, reporting each step. */
function stepper(
	claim: Pick<ReturnType<typeof createRunClaimApi>, "appEvents">,
) {
	const lives = new Map<string, AppLife>();
	return (name: string, event: AppEvent) => {
		const previous =
			lives.get(name) ??
			initialLife({
				optional: false,
				worker: true,
				checked: false,
				attached: false,
			});
		const life = transition(previous, event);
		lives.set(name, life);
		void claim.appEvents.onAppPhase?.(name, life, previous);
	};
}

/** The claim of an environment at `root` that selected its one service. */
function claimApi(
	projectName: string,
	root: string,
	options?: RunClaimContext["config"]["options"],
) {
	const url = "postgresql://postgres:postgres@localhost:5432/demo";
	const env = {
		projectName,
		root,
		services: resolveServices({ postgres: { port: 5432 } }),
		ports: { postgres: 5432 },
		urls: { postgres: url },
		loopbackUrls: { postgres: url },
	};
	const source = (): RunSource => ({
		...env,
		sessionId: api.sessionId,
		projectPrefix: "demo",
		isWorktree: false,
		portMode: "offset",
		workspaceId: "",
		details: () => ({}),
		publicUrls: {},
		hosts: null,
		containerRuntime: "docker",
		resolvePrimaryApp: () => undefined,
	});
	const api = createRunClaimApi(
		{
			...env,
			config: { projectPrefix: "demo", services: {}, options },
			worktree: false,
			selectedServiceKeys: ["postgres"],
			runtime: { name: "docker" },
			runtimeBinary: "docker",
		},
		{ exportedEnv: () => ({}) },
		source,
	);
	return api;
}

describe("createRunClaimApi", () => {
	const demoClaim = (options?: RunClaimContext["config"]["options"]) =>
		claimApi("demo-claim", home(), options);

	async function entryOf(sessionId: string) {
		const entry = (await loadRuns()).find((run) => run.sessionId === sessionId);
		expect(entry).toBeDefined();
		return entry;
	}

	const holdOf = async (sessionId: string) => (await entryOf(sessionId))?.hold;

	// The claim is the entry `docker exec` reads while services start, before the
	// run publishes.
	it("records the container name Compose gives the service", async () => {
		const claim = demoClaim();
		await claim.claimRun();
		const [service] = (await entryOf(claim.sessionId))?.services ?? [];
		expect(service?.container?.name).toBe("demo-claim-postgres-1");
		await claim.retireRun({ containersDown: true });
	});

	it("claims again after a claim that never reached the registry", async () => {
		// A start that skips an aborted claim creates containers no entry owns.
		const claim = demoClaim();
		await expect(
			claim.claimRun({ signal: AbortSignal.abort() }),
		).rejects.toThrow();
		expect(claim.claimedAt).toBeUndefined();

		await claim.claimRun();
		await entryOf(claim.sessionId);
		await claim.retireRun({ containersDown: true });
	});

	const cliDefault = { defaultIdleTimeoutMs: 180_000 };
	it.each([
		[
			"a library start keeps, whatever autoShutdown says",
			{},
			60_000,
			undefined,
		],
		["the caller's default", cliDefault, undefined, 180_000],
		["autoShutdown over the default", cliDefault, 60_000, 60_000],
		["autoShutdown: false over the default", cliDefault, false, undefined],
		[
			"an explicit hold over everything",
			{ idleTimeoutMs: 5_000 },
			60_000,
			5_000,
		],
		[
			"an explicit false over everything",
			{ idleTimeoutMs: false, ...cliDefault },
			60_000,
			undefined,
		],
	] as const)("holds: %s", async (_name, options, autoShutdown, ms) => {
		const claim = demoClaim({ autoShutdown });
		await claim.claimRun(options);
		expect(await holdOf(claim.sessionId)).toEqual(
			ms === undefined
				? { kind: "checkout" }
				: { kind: "timed", ms, inherited: false },
		);
		await claim.retireRun({ containersDown: true });
	});

	it("keeps the hold it was first claimed with when `restart()` claims again", async () => {
		// `restart()` retires the claim and claims again with only a signal: a lost
		// hold keeps the containers forever.
		const claim = demoClaim();
		const fiveSeconds: RunHold = { kind: "timed", ms: 5_000, inherited: false };
		await claim.claimRun({ idleTimeoutMs: 5_000 });
		expect(await holdOf(claim.sessionId)).toEqual(fiveSeconds);

		await claim.retireRun({ containersDown: true });
		await claim.claimRun({});
		expect(await holdOf(claim.sessionId)).toEqual(fiveSeconds);

		await claim.retireRun({ containersDown: true });
		await claim.claimRun({ idleTimeoutMs: false });
		expect(await holdOf(claim.sessionId)).toEqual({ kind: "checkout" });
		await claim.retireRun({ containersDown: true });
	});

	it("takes over the hold of a stack another run left in its hold, unless it asked for a hold itself", async () => {
		// A library `start()` that reuses its containers is the newest entry, whose
		// "keep forever" would pin the stack.
		const cli = demoClaim();
		await cli.claimRun({ defaultIdleTimeoutMs: 180_000 });
		await cli.releaseRun();

		const script = demoClaim();
		await script.claimRun();
		expect(await holdOf(script.sessionId)).toEqual({
			kind: "timed",
			ms: 180_000,
			inherited: true,
		});

		// `--keep-containers` asks for no hold on purpose: nothing to inherit.
		const kept = demoClaim();
		await kept.claimRun({ idleTimeoutMs: false });
		expect(await holdOf(kept.sessionId)).toEqual({ kind: "checkout" });

		for (const claim of [cli, script, kept])
			await claim.retireRun({ containersDown: true });
	});

	it("marks the claimed services ready once they were waited for", async () => {
		const claim = demoClaim();
		await claim.claimRun();
		const status = async () =>
			(await entryOf(claim.sessionId))?.services[0]?.status;
		expect(await status()).toBe("starting");

		claim.servicesReady(["postgres"]);
		await until(async () => (await status()) === "ready", {
			what: "the service to read ready",
		});
		await claim.retireRun({ containersDown: true });
	});
});

describe("a claim's lifecycle and its apps", () => {
	const appClaimApi = (root: string) => claimApi("demo-apps", root);
	const worker = (exclusive?: string) =>
		resolveApp({
			kind: "worker",
			devCommand: "true",
			...(exclusive ? { exclusive } : {}),
		});

	it("has no claim time once released or retired", async () => {
		// `explainMissingContainers` reads removals since the claim.
		const claim = appClaimApi(mkdtempSync(join(home(), "claimed-at-")));
		expect(claim.claimedAt).toBeUndefined();
		await claim.claimRun();
		expect(claim.claimedAt).toBeNumber();
		await claim.releaseRun();
		expect(claim.claimedAt).toBeUndefined();
		await claim.claimRun();
		await claim.retireRun({ containersDown: true });
		expect(claim.claimedAt).toBeUndefined();
	});

	it("gives back only what the failed start took, when starts overlap", async () => {
		// A failed start gives back its own leases, not those of the one beside it.
		const claim = appClaimApi(mkdtempSync(join(home(), "overlap-")));
		const first = await claim.claimApps({ a: worker("demo:a") }, appsOnly);
		await claim.claimApps({ b: worker("demo:b") }, appsOnly);

		await claim.abandonApps(first.apps);

		const held = (await readLeases()).map((lease) => lease.key);
		expect(held).toEqual(["demo:b"]);
		await claim.releaseApps();
	});

	it("records a restart and a parked app on the rows, as `dev` does", async () => {
		// Or `buncargo wait` answers from the process being replaced.
		const root = mkdtempSync(join(home(), "restart-park-"));
		const claim = appClaimApi(root);
		const session = { sessionId: claim.sessionId };
		const status = async (name: string) =>
			(await loadRuns())
				.find((run) => run.sessionId === claim.sessionId)
				?.apps.find((app) => app.name === name)?.status;
		await claim.claimApps({ web: worker(), jobs: worker() }, appsOnly);
		const step = stepper(claim);
		step("web", { type: "spawned", pid: 1_000_011, probation: false });
		step("jobs", { type: "spawned", pid: 1_000_012, probation: false });
		step("web", { type: "ready" });

		step("web", { type: "restarting", reason: "requested" });
		const failure = new AppFailure("jobs", "not-ready", "did not respond");
		step("jobs", { type: "failed", failure, park: true });
		await flushRunPatches(session);

		expect(await status("web")).toBe("starting");
		expect(await status("jobs")).toBe("failed");
		await claim.releaseApps();
	});

	it("never reads a service `buncargo stop` stopped as ready, until a start ensures it again", async () => {
		// A library `claimApps` describes every service `ready`, and the readiness
		// report is queued: either can land after the stop.
		const root = mkdtempSync(join(home(), "stopped-service-"));
		const claim = appClaimApi(root);
		const session = { sessionId: claim.sessionId };
		const status = async () =>
			(await loadRuns()).find((run) => run.sessionId === claim.sessionId)
				?.services[0]?.status;
		await claim.claimRun();
		await patchRun(claim.sessionId, {
			services: [{ name: "postgres", status: "stopped" }],
		});
		claim.servicesReady(["postgres"]);
		await flushRunPatches(session);
		expect(await status()).toBe("stopped");

		await claim.claimApps(
			{ jobs: worker() },
			{ ...appsOnly, serviceNames: ["postgres"] },
		);
		expect(await status()).toBe("stopped");

		// A second `start()` under the same claim brings it up again.
		await claim.claimRun();
		claim.servicesReady(["postgres"]);
		await flushRunPatches(session);
		expect(await status()).toBe("ready");
		await claim.releaseApps();
		await claim.retireRun({ containersDown: true });
	});

	it("leaves a restarted app starting when a later start lists another", async () => {
		// Replaying the rows must not put the old `failed` over the new process.
		const root = mkdtempSync(join(home(), "replay-"));
		const claim = appClaimApi(root);
		const session = { sessionId: claim.sessionId };
		const row = async () =>
			(await loadRuns()).find((run) => run.sessionId === claim.sessionId)
				?.apps[0];
		await claim.claimApps({ first: worker() }, appsOnly);
		const step = stepper(claim);
		step("first", { type: "spawned", pid: 1_000_001, probation: false });
		step("first", {
			type: "exited",
			exit: { code: 1, signal: null },
			runEnding: false,
		});
		await flushRunPatches(session);
		expect((await row())?.status).toBe("failed");
		step("first", { type: "spawned", pid: 1_000_002, probation: false });

		await claim.claimApps({ second: worker() }, appsOnly);
		await flushRunPatches(session);

		expect(await row()).toMatchObject({ pid: 1_000_002, status: "starting" });
		await claim.releaseApps();
	});
});

describe("a library start's apps", () => {
	/** The registry is written behind the start; read it until `ready` holds. */
	function entryWhen(
		root: string,
		sessionId: string,
		ready: (run: RunEntry) => boolean,
	): Promise<RunEntry> {
		return until(
			async () =>
				(await findRunsByRoot(root)).find(
					(entry) => entry.sessionId === sessionId && ready(entry),
				),
			{ what: `run ${sessionId}'s entry` },
		);
	}

	it("lists an app-only run with its apps while they run, and withdraws it on stop", async () => {
		// `ls`, `stop` and BuncargoBar read this entry.
		const root = mkdtempSync(join(home(), "app-only-"));
		const env = createDevEnvironment(
			{
				projectPrefix: "library-apps",
				services: {},
				apps: {
					jobs: {
						kind: "worker",
						devCommand: `${process.execPath} -e 'setInterval(() => {}, 1000)'`,
						exclusive: "library-apps:jobs",
					},
				},
				tasks: { lint: { command: "true", description: "Lint" } },
				options: { verbose: false },
			},
			{ root },
		);
		const pids = await env.start({
			productionBuild: false,
			verbose: false,
			watchdog: false,
		});
		try {
			const run = await entryWhen(
				root,
				env.sessionId,
				(entry) =>
					entry.apps[0]?.status === "ready" &&
					entry.apps[0]?.processIdentity !== undefined,
			);
			expect(run?.pid).toBe(process.pid);
			expect(run?.services).toEqual([]);
			expect(run?.apps).toMatchObject([
				{
					name: "jobs",
					kind: "worker",
					pid: pids?.jobs,
					exclusive: "library-apps:jobs",
					status: "ready",
				},
			]);
			// BuncargoBar's run button reads them off the entry.
			expect(run?.tasks).toEqual([{ name: "lint", description: "Lint" }]);
		} finally {
			await env.stop({ verbose: false });
		}

		expect(
			(await loadRuns()).filter((run) => run.sessionId === env.sessionId),
		).toEqual([]);
		expect(await readLeases()).toEqual([]);
	});

	it("keeps an earlier app's row when a later start lists another", async () => {
		// The second publish rewrites every row as `starting`; the first app
		// would otherwise lose the pid `stop` needs to signal it.
		const root = mkdtempSync(join(home(), "two-starts-"));
		const app = {
			kind: "worker" as const,
			devCommand: `${process.execPath} -e 'setInterval(() => {}, 1000)'`,
		};
		const env = createDevEnvironment(
			{
				projectPrefix: "library-two-starts",
				services: {},
				apps: { first: app, second: app },
				options: { verbose: false },
			},
			{ root },
		);
		try {
			const first = await env.startServers({ onlyApps: ["first"] });
			const second = await env.startServers({ onlyApps: ["second"] });
			const run = await entryWhen(root, env.sessionId, (entry) =>
				entry.apps.every(
					(row) => row.status === "ready" && row.processIdentity,
				),
			);
			expect(
				run?.apps.map(({ name, pid, status }) => ({ name, pid, status })),
			).toEqual([
				{ name: "first", pid: first.first, status: "ready" },
				{ name: "second", pid: second.second, status: "ready" },
			]);
		} finally {
			await env.stop({ verbose: false });
		}
	});
});
