import { beforeEach, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveApps, resolveServices } from "../../../config/resolve";
import { ROUTES_FILENAME } from "../../../core/hosts/paths";
import { buildRunEntry } from "../../../core/run-registry";
import type { RunEntry } from "../../../core/run-registry-read";
import {
	type EnvOverrides,
	fakeBinary,
	NOT_CI,
	useTempDirs,
} from "../../../core/test-env.testing";
import {
	dockerListLine,
	fakeDocker,
} from "../../../docker/fake-docker.testing";
import { spawnCli } from "../../cli.testing";
import type { StatusJson } from "../../json-documents";
import {
	appStatusLines,
	describePlannedOffset,
	runDetailLines,
	runHealth,
	seedStatusLine,
	startableIn,
} from "./status";

const tempDir = useTempDirs();
let dir: string;

beforeEach(() => {
	dir = tempDir("buncargo-status-");
	mkdirSync(join(dir, "home", ".buncargo"), { recursive: true });
	writeFileSync(
		join(dir, "dev.config.ts"),
		`export default { projectPrefix: "statusjson", services: {}, apps: { web: { port: 5173, devCommand: "true" } }, options: { hosts: true } };`,
	);
});
/** A developer's machine with `dir/home` as HOME. */
const developer = (env: EnvOverrides = {}): EnvOverrides => ({
	...NOT_CI,
	HOME: join(dir, "home"),
	...env,
});

/** `buncargo status --json` in `dir` as a child, so the daemon this process serves is not blocked. */
async function spawnStatusJson(env: EnvOverrides = {}) {
	const { exitCode, stdout, stderr } = await spawnCli(
		dir,
		["status", "--json"],
		{
			env: developer(env),
		},
	);
	if (exitCode !== 0) throw new Error(`status exited ${exitCode}: ${stderr}`);

	return stdout;
}

async function status(): Promise<StatusJson> {
	return JSON.parse(
		await spawnStatusJson({ BUNCARGO_HOSTS: undefined }),
	) as StatusJson;
}

it("reports named hosts once a live run registered them, with their URLs", async () => {
	const before = await status();
	// `status --json | head -40` cut the runs off when they came last. The
	// rest is StatusJson: a key may be added, never dropped.
	expect(Object.keys(before)).toEqual([
		"runs",
		"project",
		"root",
		"portOffset",
		"portMode",
		"portOffsetProvenance",
		"usesContainers",
		"composeFile",
		"runtime",
		"checkSlots",
		"ports",
		"urls",
		"loopbackUrls",
		"containers",
		"hosts",
		"tunnels",
		"recentStops",
		"envOverrides",
		"links",
		"strayLoopbackUrls",
	]);
	expect(before.hosts?.active).toBe(false);
	expect(before.urls.web).toMatch(/^http:\/\/localhost:\d+$/);

	const plan = before.hosts?.plan ?? [];
	expect(plan.length).toBeGreaterThan(0);

	// A live run (this process) registered them, as `buncargo dev` does.
	const routesPath = join(dir, "home", ".buncargo", ROUTES_FILENAME);
	writeFileSync(
		routesPath,
		JSON.stringify({
			version: 1,
			routes: plan.map((entry) => ({
				hostname: entry.hostname,
				port: entry.targetPort,
				kind: "app",
				name: "web",
				root: dir,
				pid: process.pid,
				updatedAt: new Date().toISOString(),
			})),
		}),
	);
	const after = await status();
	expect(after.hosts?.active).toBe(true);
	expect(after.urls.web).toStartWith("https://");
	expect(plan.some((entry) => after.urls.web?.includes(entry.hostname))).toBe(
		true,
	);
}, 30_000);

it("says where the next run moves an unclaimed block, and which port forced it", () => {
	const ports = {
		postgres: { port: 6032, state: "free", owner: null },
		api: {
			port: 8600,
			state: "foreign",
			owner:
				"port 8600 held by process 74437 (bun) in /Users/x/.Trash/t3-348bb4e1/apps/backend",
		},
	};
	expect(describePlannedOffset({ offset: 5600, planned: 5600, ports })).toBe(
		undefined,
	);
	expect(describePlannedOffset({ offset: 5600, planned: 5700, ports })).toEqual(
		{
			offset: 5700,
			reason:
				"api: port 8600 held by process 74437 (bun) in /Users/x/.Trash/t3-348bb4e1/apps/backend",
		},
	);
});

it("reads a run with a service down under it as degraded", () => {
	expect(runHealth({ services: [{ name: "postgres", status: "ready" }] })).toBe(
		"ok",
	);
	expect(
		runHealth({
			services: [
				{
					name: "postgres",
					status: "ready",
					problem: {
						state: "stopped",
						detail: "postgres stopped (exit 0)",
						since: "2026-10-19T14:16:53.000Z",
					},
				},
			],
		}),
	).toBe("degraded");
});

it("starts the plain status with one aligned line per app", () => {
	expect(
		appStatusLines(
			[
				{
					apps: [
						{
							name: "api",
							status: "ready",
							openUrl: "https://api.app.localhost",
						},
						{ name: "worker", status: "failed" },
					],
					startable: [],
				},
			],
			0,
		),
	).toEqual([
		"apps:",
		"  api     ready   https://api.app.localhost",
		"  worker  failed",
	]);
	expect(appStatusLines([], 0)).toEqual([
		"apps: no live run (start one with `buncargo dev --detach`)",
	]);
});

// An emulator CLI killed under a live run read `stopped`, as if asked to.
it("says an app exited on its own rather than stopped, and how", () => {
	expect(
		appStatusLines(
			[
				{
					apps: [
						{ name: "firebase", status: "failed", exit: "signal SIGKILL" },
						{ name: "seed-db", status: "stopped", exit: "signal SIGTERM" },
						{ name: "api", status: "failed", exit: "exit 1" },
						{ name: "web", status: "stopped" },
					],
					startable: [],
				},
			],
			0,
		),
	).toEqual([
		"apps:",
		"  firebase  failed (signal SIGKILL)",
		"  seed-db   exited (signal SIGTERM)",
		"  api       failed (exit 1)",
		"  web       stopped · buncargo restart web",
	]);
});

it("shows (local: loopbackUrl) alongside plain-HTTP remote URLs", () => {
	expect(
		appStatusLines(
			[
				{
					apps: [
						{
							name: "web",
							status: "ready",
							openUrl: "http://worker.ts.net:3000",
							loopbackUrl: "http://localhost:3000",
						},
						{
							name: "api",
							status: "ready",
							openUrl: "https://api.app.localhost",
							loopbackUrl: "http://localhost:3001",
						},
					],
					startable: [],
				},
			],
			0,
		),
	).toEqual([
		"apps:",
		"  web  ready  http://worker.ts.net:3000 (local: http://localhost:3000)",
		"  api  ready  https://api.app.localhost",
	]);
});

// A functions rebuild left no trace an agent could read: the last step an
// app's process reached shows under it.
it("shows the last step an app reached, and when a failed one failed", () => {
	const at = "2026-11-30T12:00:00.000Z";
	const now = Date.parse(at) + 12_000;
	const firebase = (failed: boolean) => ({
		name: "firebase",
		status: "ready" as const,
		milestones: [
			{ text: "functions loaded: 122", at: "2026-11-30T11:59:00.000Z" },
			{
				text: "functions rebuild failed (src/a.ts changed): exited with 2",
				at,
				failed,
			},
		],
	});
	expect(
		appStatusLines([{ apps: [firebase(false)], startable: [] }], now),
	).toEqual([
		"apps:",
		"  firebase  ready",
		"    last step: functions rebuild failed (src/a.ts changed): exited with 2 (12s ago)",
	]);
	expect(
		appStatusLines([{ apps: [firebase(true)], startable: [] }], now)[2],
	).toBe(
		"    last step: failed: functions rebuild failed (src/a.ts changed): exited with 2 (12s ago)",
	);
});

// `status` read every app ready while the seed after them still ran, so an
// agent started testing against an empty emulator.
it("shows the seed while it runs and how it ended", () => {
	const run = {
		apps: [{ name: "firebase", status: "ready" as const }],
		startable: [],
	};
	const startedAt = "2026-11-29T10:00:00.000Z";
	const now = Date.parse(startedAt) + 12_000;
	const seed = { command: "pnpm -s seed", startedAt };

	expect(
		appStatusLines([{ ...run, seed: { ...seed, status: "running" } }], now),
	).toEqual([
		"apps:",
		"  firebase  ready",
		"seed: running for 12s (pnpm -s seed)",
	]);
	expect(
		seedStatusLine(
			{
				...seed,
				status: "succeeded",
				durationMs: 125_000,
				rerunAfter: ["firebase"],
			},
			now,
		),
	).toBe(
		"seed: succeeded in 2m 5s (pnpm -s seed, rerun after firebase restarted)",
	);
	expect(
		seedStatusLine({ ...seed, status: "failed", durationMs: 3_400 }, now),
	).toBe(
		"seed: failed after 3s; its output: buncargo logs seed (pnpm -s seed)",
	);
	// A run with no seed says nothing about one.
	expect(appStatusLines([run], now)).toEqual(["apps:", "  firebase  ready"]);
});

it("lists the apps a run left out, with what each brings and the command that starts it", () => {
	const config = {
		apps: resolveApps({
			api: { port: 3000, devCommand: "bun api.ts" },
			mobile: {
				port: 8081,
				devCommand: "bunx expo start",
				requiredApps: ["api", "metro"],
			},
			metro: { port: 8082, devCommand: "bun metro.ts" },
			search: {
				port: 3002,
				devCommand: "bun search.ts",
				requiredServices: ["redis"],
			},
			docs: { port: 3003, devCommand: false },
		}),
		services: resolveServices({ redis: { port: 6379 } }),
	};
	const run = {
		sessionId: "s1",
		apps: [{ name: "api", status: "ready" as const, pid: 42 }],
		services: [],
	};

	const alone = { elsewhere: new Set<string>(), pickRun: false };
	const startable = startableIn(config, run, alone);
	expect(startable).toEqual([
		{
			name: "mobile",
			apps: ["metro", "mobile"],
			missingServices: [],
			command: "buncargo restart mobile",
		},
		{
			name: "metro",
			apps: ["metro"],
			missingServices: [],
			command: "buncargo restart metro",
		},
		{
			name: "search",
			apps: ["search"],
			missingServices: ["redis"],
			command: "buncargo dev --apps=api,search",
		},
	]);
	expect(
		startableIn(config, run, { ...alone, pickRun: true })[0]?.command,
	).toBe("buncargo restart mobile --run=s1");
	// Another run of the checkout runs `mobile`: starting it here would kill it.
	expect(
		startableIn(config, run, { ...alone, elsewhere: new Set(["mobile"]) }).map(
			(app) => app.name,
		),
	).toEqual(["metro", "search"]);

	expect(appStatusLines([{ ...run, startable }], 0)).toEqual([
		"apps:",
		"  api     ready",
		"  mobile  off    buncargo restart mobile",
		"  metro   off    buncargo restart metro",
		"  search  off    needs redis: buncargo dev --apps=api,search",
	]);

	// Two runs where only the first has redis: prefer the run that can start
	// `search` directly over the second run that is missing `redis`.
	expect(
		appStatusLines(
			[
				{
					apps: [{ name: "worker", status: "ready" as const }],
					startable: [
						{
							name: "search",
							apps: ["search"],
							missingServices: [],
							command: "buncargo restart search --run=s1",
						},
					],
				},
				{
					apps: [{ name: "api", status: "ready" as const }],
					startable: [
						{
							name: "search",
							apps: ["search"],
							missingServices: ["redis"],
							command: "buncargo dev --apps=api,search",
						},
					],
				},
			],
			0,
		),
	).toEqual([
		"apps:",
		"  worker  ready",
		"  api     ready",
		"  search  off    buncargo restart search --run=s1",
	]);
});

/**
 * `status --json` in `dir` against `docker`, with an `lsof` on `PATH` that
 * lists no listener and counts its calls.
 */
async function statusForks(
	docker: ReturnType<typeof fakeDocker>,
	extraEnv: Record<string, string>,
) {
	const bin = join(dir, "bin");
	mkdirSync(bin);
	const lsofCalls = join(dir, "lsof-calls");
	fakeBinary(bin, "lsof", `echo "$*" >> '${lsofCalls}'\nexit 1\n`);
	writeFileSync(
		join(dir, "dev.config.ts"),
		`export default {
			projectPrefix: "forks",
			docker: { runtime: "docker", binary: ${JSON.stringify(docker.binary)} },
			services: {
				postgres: { port: 15432, docker: { image: "postgres:16" } },
				redis: { port: 16379, docker: { image: "redis:7" } },
				mail: { port: 18025, docker: { image: "axllent/mailpit" } },
			},
			apps: {
				web: { port: 15173, devCommand: "true" },
				api: { port: 18080, devCommand: "true" },
				admin: { port: 15174, devCommand: "true" },
			},
		};`,
	);
	const stdout = await spawnStatusJson({
		PATH: `${bin}:${process.env.PATH}`,
		...extraEnv,
	});

	return {
		result: JSON.parse(stdout) as {
			ports: Record<string, { state: string; owner: string | null }>;
			portOffsetProvenance: string;
			runtime: { running: boolean };
			checkSlots: { capacity: number; enabled: boolean; holders: unknown[] };
		},
		dockerCommands: docker.calls().map((args) => args[0]),
		lsofCalls: existsSync(lsofCalls)
			? readFileSync(lsofCalls, "utf8").trim().split("\n").length
			: 0,
	};
}

// On Linux, listeners come from `/proc/net/tcp{,6}` with zero `lsof` forks; on
// macOS, one `lsof` answers every port at once.
const expectedLsofCalls = process.platform === "linux" ? 0 : 1;

it("reads six ports with at most one lsof and one docker ps, and reports the check slots", async () => {
	const docker = fakeDocker({
		ps: {
			stdout: `${dockerListLine({
				id: "a1",
				name: "forks-postgres-1",
				ports: "127.0.0.1:15432->5432/tcp",
				project: "other",
			})}\n`,
		},
	});
	try {
		// A pinned offset, so the ports are the config's own.
		const { result, dockerCommands, lsofCalls } = await statusForks(docker, {
			BUNCARGO_PORT_OFFSET: "0",
		});

		expect(Object.keys(result.ports)).toHaveLength(6);
		expect(result.ports.postgres?.state).toBe("foreign");
		expect(result.runtime.running).toBe(true);
		expect(result.checkSlots).toMatchObject({
			capacity: 3,
			enabled: true,
			holders: [],
		});
		expect(dockerCommands).toEqual(["ps"]);
		expect(lsofCalls).toBeLessThanOrEqual(expectedLsofCalls);
	} finally {
		docker.remove();
	}
}, 30_000);

it("plans an unclaimed hash block from the same reading, without a probe of its own", async () => {
	const docker = fakeDocker({ ps: { stdout: "" } });
	try {
		const { result, dockerCommands, lsofCalls } = await statusForks(docker, {});

		expect(result.portOffsetProvenance).toBe("hash");
		expect(dockerCommands).toEqual(["ps"]);
		expect(lsofCalls).toBeLessThanOrEqual(expectedLsofCalls);
	} finally {
		docker.remove();
	}
}, 30_000);

it("leaves the container runtime out when the config has no services", async () => {
	const docker = fakeDocker({ ps: { stdout: "" } });
	try {
		writeFileSync(
			join(dir, "dev.config.ts"),
			`export default {
				projectPrefix: "noservices",
				docker: { runtime: "docker", binary: ${JSON.stringify(docker.binary)} },
				services: {},
				apps: { web: { port: 15173, devCommand: "true" } },
			};`,
		);
		const json = JSON.parse(await spawnStatusJson()) as StatusJson;
		// The shape scripts read stays: only `usesContainers` says it is unused.
		expect(json.usesContainers).toBe(false);
		expect(json.composeFile).toEndWith(".yml");
		expect(json.runtime.name).toBe("docker");
		expect(json.containers).toEqual([]);
		const callsAfterJson = docker.calls().length;

		const { stdout } = await spawnCli(dir, ["status"], { env: developer() });
		expect(stdout).toContain("ports:");
		expect(stdout).not.toContain("composeFile:");
		expect(stdout).not.toContain("runtime:");
		expect(stdout).not.toContain("containers:");
		// The printed status never reaches the runtime.
		expect(docker.calls().length).toBe(callsAfterJson);
	} finally {
		docker.remove();
	}
}, 30_000);

// The Functions inspector (`firebase({ inspectFunctions })`) is a `describe`
// row: `status` prints it under the apps. The Emulator UI is too, but the
// `firebase` app's line shows that URL already.
it("prints each live run's labelled values once, leaving out an app's own URL", () => {
	const details = [
		{ label: "Firebase Emulator UI", value: "http://localhost:4100" },
		{ label: "Functions inspector", value: "127.0.0.1:9329" },
	];
	const apps = [
		{ name: "firebase", status: "ready", openUrl: "http://localhost:4100" },
	] as RunEntry["apps"];
	expect(
		runDetailLines([{ details, apps }, { details, apps: [] }, { apps: [] }]),
	).toEqual(["details:", "  Functions inspector: 127.0.0.1:9329"]);
	expect(runDetailLines([])).toEqual([]);
});

it("supports --fast --json skipping docker calls, reports portMode/loopbackUrls/warmStatus/recentErrors, and counts only live apps in header", async () => {
	const docker = fakeDocker({ ps: { stdout: "" } });
	try {
		writeFileSync(
			join(dir, "dev.config.ts"),
			`export default {
				projectPrefix: "faststatus",
				docker: { runtime: "docker", binary: ${JSON.stringify(docker.binary)} },
				services: { postgres: { port: 15432, docker: { image: "postgres:16" } } },
				apps: { web: { port: 15173, devCommand: "true" }, api: { port: 18080, devCommand: "true" } },
			};`,
		);
		const runsPath = join(dir, "home", ".buncargo", "runs.json");
		writeFileSync(
			runsPath,
			JSON.stringify({
				version: 2,
				runs: [
					{
						...buildRunEntry({
							sessionId: "fast-s1",
							projectPrefix: "faststatus",
							projectName: "faststatus",
							root: dir,
							isWorktree: false,
						}),
						services: [],
						apps: [
							{
								name: "web",
								pid: process.pid,
								port: 15173,
								url: "http://localhost:15173",
								openUrl: "http://localhost:15173",
								loopbackUrl: "http://localhost:15173",
								status: "ready",
								warm: ["/login"],
								milestones: [
									{
										text: "warmed /login in 1.2s",
										at: "2026-12-10T00:00:01.000Z",
									},
								],
							},
							{
								name: "api",
								port: 18080,
								url: "http://localhost:18080",
								openUrl: "http://localhost:18080",
								loopbackUrl: "http://localhost:18080",
								status: "stopped",
								pid: process.ppid,
								processIdentity: "previous process",
								warm: ["/login"],
								milestones: [
									{
										text: "warmed /login in 0.3s",
										at: "2026-12-10T00:00:00.000Z",
									},
								],
							},
						],
					},
				],
			}),
		);

		const fast = await spawnCli(dir, ["status", "--fast", "--json"], {
			env: developer(),
		});
		expect(fast.exitCode).toBe(0);
		expect(docker.calls()).toHaveLength(0);
		const parsed = JSON.parse(fast.stdout) as StatusJson;
		expect(parsed.portMode).toBe("offset");
		expect(parsed.loopbackUrls.web).toMatch(/^http:\/\/localhost:\d+$/);
		expect(parsed.runs[0]?.apps[0]?.warmStatus).toBe("warmed");
		expect(parsed.runs[0]?.apps[0]?.pid).toBe(process.pid);
		expect(parsed.runs[0]?.apps[1]?.warmStatus).toBe("none");
		expect(parsed.runs[0]?.apps[1]).not.toHaveProperty("pid");
		expect(parsed.runs[0]?.apps[1]).not.toHaveProperty("processIdentity");

		const human = await spawnCli(dir, ["status", "--fast"], {
			env: developer(),
		});
		expect(human.exitCode).toBe(0);
		expect(human.stdout).toContain("run fast-s1: 1 app");
		expect(human.stdout).toContain("stopped · buncargo restart api");
	} finally {
		docker.remove();
	}
}, 30_000);
