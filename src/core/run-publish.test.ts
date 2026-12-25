import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCommand } from "../cli/command-spec";
import { stopCommand, stopTarget } from "../cli/commands/stop";

const handleStop = (args: string[]) => runCommand(stopCommand, args);

import { resolveApps, resolveServices } from "../config/resolve";
import * as identities from "./process-identity";
import { readProcessIdentity } from "./process-identity";
import {
	flushRunPatches,
	patchCurrentRun,
	publishCurrentRun,
	type RunSource,
	recordAppSpawn,
	recordAppUrls,
} from "./run-publish";
import { loadRuns, readLiveRuns } from "./run-registry";
import { detachedRunEnv } from "./runtime-flags";
import { useEnv, useTempDirs, useTempHome } from "./test-env.testing";
import { DETACHED_IDLE_LIMIT_MS } from "./watchdog-constants";

useTempHome();
useEnv({ BUNCARGO_DETACHED: undefined, BUNCARGO_HOSTS: undefined });
const tempDir = useTempDirs();
let root: string;
beforeEach(() => {
	root = tempDir("buncargo-publish-");
});
const LOOPBACK = {
	db: "postgresql://localhost:5432/db",
	other: "http://localhost:6379",
	web: "http://localhost:3000",
};

function source(sessionId = "session-a"): RunSource {
	return {
		sessionId,
		projectPrefix: "fixture",
		projectName: "fixture",
		root,
		isWorktree: false,
		portMode: "offset",
		workspaceId: "",
		details: () => ({}),
		ports: { db: 5432, other: 6379, web: 3000 },
		urls: LOOPBACK,
		loopbackUrls: LOOPBACK,
		publicUrls: {},
		hosts: null,
		services: resolveServices({
			db: {
				port: 5432,
				serviceName: "database",
				docker: { image: "postgres" },
			},
			other: { port: 6379 },
		}),
		containerRuntime: "docker",
		containerRuntimeBinary: join(root, "custom docker"),
		resolvePrimaryApp: () => "web",
	};
}

/** Publish a run of `apps` and `serviceNames`, and read back its stored entry. */
async function publish(
	env: RunSource,
	input: Partial<Parameters<typeof publishCurrentRun>[1]> = {},
) {
	await publishCurrentRun(env, {
		apps: {},
		serviceNames: [],
		exportedEnv: () => ({}),
		...input,
	});
	const run = (await loadRuns()).find(
		(entry) => entry.sessionId === env.sessionId,
	);
	if (!run) throw new Error("run not published");
	return run;
}

const WEB = resolveApps({ web: { port: 3000, devCommand: "bun dev" } });

describe("published run ownership", () => {
	it("records each integration's app fields under its name, beside the row's own", async () => {
		// Merged flat, a `describeApp` that returned `url` overwrote the row's.
		const run = await publish(
			{
				...source(),
				integrations: [
					{
						name: "phone",
						describeApp: ({ name }) =>
							name === "web"
								? { scheme: "web", url: "phone://web" }
								: undefined,
					},
				],
			},
			{
				apps: resolveApps({
					web: { port: 3000, devCommand: "bun dev" },
					api: { port: 3001, devCommand: "bun api" },
				}),
			},
		);
		const web = run.apps.find((app) => app.name === "web");
		expect(web?.integrations).toEqual({
			phone: { scheme: "web", url: "phone://web" },
		});
		expect(web?.url).toBe("http://localhost:3000");
		expect(run.apps.find((app) => app.name === "api")).not.toHaveProperty(
			"integrations",
		);
	});

	it("publishes selected services with exact alias, runtime binary and process identity", async () => {
		const env = source("session-a");
		const run = await publish(env, {
			apps: WEB,
			serviceNames: ["db"],
		});
		expect(run.sessionId).toBe("session-a");
		expect(run.processIdentity).toBe(readProcessIdentity(process.pid));
		expect(run.services).toHaveLength(1);
		expect(run.services[0]?.container).toMatchObject({
			runtime: "docker",
			service: "database",
			// What `docker exec` takes: Compose adds the replica number.
			name: "fixture-database-1",
			binary: join(root, "custom docker"),
		});
	});

	it("batches spawn identities and ordered terminal updates without losing captures", async () => {
		const env = source("batch");
		await publish(env, {
			apps: resolveApps({
				web: { port: 3000, devCommand: "bun dev" },
				worker: { kind: "worker", devCommand: "bun worker" },
			}),
		});
		const writes = [
			recordAppSpawn(env, "web", process.pid, false),
			recordAppSpawn(env, "worker", process.ppid, false),
			patchCurrentRun(env, { captures: { first: "a" } }),
			patchCurrentRun(env, { apps: [{ name: "web", status: "failed" }] }),
			patchCurrentRun(env, {
				apps: [
					{ name: "web", status: "ready" },
					{ name: "worker", status: "ready" },
				],
			}),
			patchCurrentRun(env, { captures: { second: "b" } }),
		];
		await flushRunPatches(env);
		await Promise.all(writes);
		const entry = (await loadRuns())[0];
		if (!entry) throw new Error("Run entry missing");
		expect(entry.apps.find((app) => app.name === "web")).toMatchObject({
			pid: process.pid,
			processIdentity: readProcessIdentity(process.pid),
			status: "failed",
		});
		expect(entry.apps.find((app) => app.name === "worker")).toMatchObject({
			pid: process.ppid,
			processIdentity: readProcessIdentity(process.ppid),
			status: "ready",
		});
		expect(entry.captures).toEqual({ first: "a", second: "b" });
	});

	it("records a Tailscale-served app's https URL as its URL, hostname and what open opens", async () => {
		const served = "https://box.tail1234.ts.net:23000";
		const env: RunSource = {
			...source("tailscale"),
			urls: { ...LOOPBACK, web: served },
			hosts: {
				active: true,
				tld: "localhost",
				mode: "tailscale",
				tailscaleUrls: { web: served },
				plan: [
					{
						kind: "app",
						name: "web",
						hostname: "fixture.localhost",
						baseHostname: "fixture.localhost",
						targetPort: 3000,
					},
				],
			},
		};
		const run = await publish(env, {
			apps: WEB,
			serviceNames: ["db"],
		});
		expect(run.apps[0]).toMatchObject({
			url: served,
			loopbackUrl: "http://localhost:3000",
			openUrl: served,
			hostname: "box.tail1234.ts.net",
		});
		// Services are not served: BuncargoBar opens them on loopback.
		expect(run.services[0]?.hostname).toBeUndefined();
	});

	it("records an app's tunnel as what open opens once the tunnel exists", async () => {
		const env = source("tunnel-urls");
		await publish(env, { apps: WEB });
		const web = async () =>
			(await loadRuns())[0]?.apps.find((app) => app.name === "web");
		expect((await web())?.openUrl).not.toContain("trycloudflare");

		(env.publicUrls as Record<string, string>).web =
			"https://web.trycloudflare.com";
		await recordAppUrls(env, ["web"], () => ({}));
		await flushRunPatches(env);
		expect(await web()).toMatchObject({
			publicUrl: "https://web.trycloudflare.com",
			openUrl: "https://web.trycloudflare.com",
		});
	});

	it("marks a run dev --detach started, with the idle limit unless --keep", async () => {
		const attached = await publish(source("session-terminal"));
		expect(attached.detached).toBeUndefined();
		expect(attached.idleLimitMs).toBeUndefined();

		process.env.BUNCARGO_DETACHED = detachedRunEnv("idle-limit");
		const limited = await publish(source("session-limited"));
		expect(limited.detached).toBe(true);
		expect(limited.idleLimitMs).toBe(DETACHED_IDLE_LIMIT_MS);

		process.env.BUNCARGO_DETACHED = detachedRunEnv("keep");
		const kept = await publish(source("session-kept"));
		expect(kept.detached).toBe(true);
		expect(kept.idleLimitMs).toBeUndefined();
	});

	it("publishes the config's tasks for the menu bar's run button", async () => {
		const run = await publish(source("session-tasks"), {
			serviceNames: ["db"],
			tasks: {
				"shop:seed": { description: "Seed the store" },
				reindex: {},
			},
		});
		expect(run.tasks).toEqual([
			{ name: "shop:seed", description: "Seed the store" },
			{ name: "reindex" },
		]);
	});

	it("refuses a mismatched recorded app pid identity before signalling", async () => {
		const run = await publish(source("session-b"), { apps: WEB });
		const { patchRun } = await import("./run-registry");
		await patchRun(run.sessionId, {
			apps: [
				{
					name: "web",
					pid: process.pid,
					processIdentity: "stale",
					status: "ready",
				},
			],
		});
		expect(
			await handleStop(["web", "--root", root, "--run", run.sessionId]),
		).toBe(3);
		expect(await readLiveRuns()).toHaveLength(1);
	});
	it("stops an app the spawner recorded, with its identity", async () => {
		// `stop` refuses to signal an app whose entry has no identity, so the
		// spawner has to record one with the pid.
		const env = source("session-d");
		const run = await publish(env, { apps: WEB });
		const app = Bun.spawn(
			[process.execPath, "--eval", "setInterval(() => {}, 1000)"],
			{
				stdout: "ignore",
				stderr: "ignore",
			},
		);
		try {
			await recordAppSpawn(env, "web", app.pid, false);
			expect(
				await handleStop(["web", "--root", root, "--run", run.sessionId]),
			).toBe(0);
			await app.exited;
			expect(app.signalCode).toBe("SIGTERM");
			expect((await loadRuns())[0]?.apps[0]?.status).toBe("stopped");
		} finally {
			app.kill("SIGKILL");
		}
	});
	it("refuses, rather than reporting it stopped, an app whose identity cannot be read", async () => {
		const env = source("session-e");
		const run = await publish(env, { apps: WEB });
		const app = Bun.spawn(
			[process.execPath, "--eval", "setInterval(() => {}, 1000)"],
			{ stdout: "ignore", stderr: "ignore" },
		);
		const read = spyOn(identities, "readProcessIdentitiesAsync");
		const errors = spyOn(console, "error").mockImplementation(() => {});
		try {
			await recordAppSpawn(env, "web", app.pid, false);
			// `ps` failed or timed out.
			read.mockResolvedValue(new Map());
			expect(
				await handleStop(["web", "--root", root, "--run", run.sessionId]),
			).toBe(3);
			const printed = errors.mock.calls.map(String).join("\n");
			expect(printed).toContain(`pid ${app.pid}'s identity could not be read`);
			expect(printed).toContain(`ps -p ${app.pid}`);
			expect(app.exitCode).toBeNull();
			expect((await loadRuns())[0]?.apps[0]?.status).not.toBe("stopped");
		} finally {
			errors.mockRestore();
			read.mockRestore();
			app.kill("SIGKILL");
		}
	});
	it("stops exactly an aliased service through its recorded binary and updates status", async () => {
		const env = source();
		const binary = env.containerRuntimeBinary ?? "";
		const calls = join(root, "calls.jsonl");
		writeFileSync(
			binary,
			`#!${process.execPath}\nimport { appendFileSync } from "node:fs"; const args = process.argv.slice(2); appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n"); if (args[0] === "ps") console.log("owned\\tfixture-database-1\\trunning\\tUp\\t\\tfixture\\tFalse\\tfixture\\t${root}\\t\\tdatabase\\nforeign\\tfixture-other-1\\trunning\\tUp\\t\\tfixture\\tFalse\\tfixture\\t${root}\\t\\tother");`,
		);
		chmodSync(binary, 0o755);
		const run = await publish(env, {
			serviceNames: ["db"],
		});
		expect(await stopTarget(run, "db", false)).toBe(0);
		const args = readFileSync(calls, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(args).toContainEqual(["stop", "owned"]);
		expect((await loadRuns())[0]?.services[0]?.status).toBe("stopped");
	});
});
