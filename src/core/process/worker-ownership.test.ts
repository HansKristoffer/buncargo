import { afterEach, expect, it } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineDevConfig } from "../../config/define-config";
import { resolveApps } from "../../config/resolve";
import { createDevEnvironment } from "../../environment";
import { readCurrentProcessIdentity } from "../process-identity";
import { until, useTempDirs, useTempHome } from "../test-env.testing";
import { AppSupervision } from "./app-supervision";
import { startDevServers } from "./dev-servers";
import type { AppChild } from "./pty-app";
import {
	decideWorkerClaim,
	findWorker,
	spawnOwnedWorker,
	stopWorker,
} from "./worker-ownership";

useTempHome("all");

// Registered first, so a test's worker stops before its directory goes.
const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await stopWorker(root, "jobs");
});
const tempDir = useTempDirs();

const fixture = () => {
	const root = tempDir("buncargo-worker-");
	roots.push(root);
	return root;
};
const command = `${process.execPath} -e 'setInterval(()=>{},1000)'`;
it("workers have an app overlay without fabricated endpoints", () => {
	const root = fixture();
	const config = defineDevConfig({
		projectPrefix: "worker",
		services: {},
		apps: {
			jobs: {
				kind: "worker",
				devCommand: command,
				staticEnv: { LOCAL: "app" },
				envVars: () => ({ VALUE: "overlay" }),
			},
		},
		env: () => ({ SHARED: "shared" }),
	});
	const env = createDevEnvironment(config, { root });
	expect(env.ports).toEqual({});
	expect(env.urls).toEqual({});
	const values = env.buildAppEnvVars("jobs");
	expect(values).toMatchObject({
		SHARED: "shared",
		LOCAL: "app",
		VALUE: "overlay",
	});
	expect(values).not.toHaveProperty("PORT");
	expect(values).not.toHaveProperty("JOBS_URL");
	// @ts-expect-error workers have no allocated port
	void env.ports.jobs;
	// @ts-expect-error workers have no generated URL
	void env.urls.jobs;
	// @ts-expect-error worker processes have no PORT contract
	void values.PORT;
});

it("serializes simultaneous worker starts and supports explicit takeover", async () => {
	const root = fixture();
	const run = () =>
		startDevServers(
			resolveApps({ jobs: { kind: "worker", devCommand: command } }),
			root,
			() => ({}),
			{},
			{
				verbose: false,
				skipContainers: true,
				waitForHealth: async () => {},
			},
		);
	const starts = await Promise.allSettled([run(), run()]);
	expect(starts.filter((result) => result.status === "fulfilled")).toHaveLength(
		1,
	);
	expect(starts.filter((result) => result.status === "rejected")).toHaveLength(
		1,
	);
	const first = await findWorker(root, "jobs");
	expect(first?.pid).toBeGreaterThan(1);
	expect(await stopWorker(root, "jobs")).toBe(true);
	const pids = await run();
	expect(pids.jobs).not.toBe(first?.pid);
});

it("an unexpected zero exit fails supervision and reports the worker", async () => {
	const root = fixture();
	const exits: string[] = [];
	await expect(
		startDevServers(
			resolveApps({
				jobs: {
					kind: "worker",
					devCommand: `${process.execPath} -e 'setTimeout(()=>process.exit(0),250)'`,
				},
			}),
			root,
			() => ({}),
			{},
			{
				verbose: false,
				skipContainers: true,
				waitForExit: true,
				waitForHealth: async () => {},
				onAppPhase: (name, life) => {
					if (life.phase === "down") exits.push(name);
				},
			},
		),
	).rejects.toThrow('App "jobs" exited with code 0');
	expect(exits).toEqual(["jobs"]);
});

it("cancels an owned worker while readiness is pending", async () => {
	const root = fixture();
	const controller = new AbortController();
	const running = startDevServers(
		resolveApps({ jobs: { kind: "worker", devCommand: command } }),
		root,
		() => ({}),
		{},
		{
			verbose: false,
			skipContainers: true,
			signal: controller.signal,
			onAppPhase: (_name, life) => {
				if (life.pid !== undefined)
					controller.abort(new Error("cancel worker"));
			},
			waitForHealth: () => new Promise(() => {}),
		},
	);
	await expect(running).rejects.toThrow("cancel worker");
	expect(await findWorker(root, "jobs")).toBeUndefined();
});

it("cancellation remains attached after library readiness and stop cleans owned workers", async () => {
	for (const cancel of [true, false]) {
		const root = fixture();
		const controller = new AbortController();
		const env = createDevEnvironment(
			{
				projectPrefix: "worker",
				services: {},
				apps: { jobs: { kind: "worker", devCommand: command } },
				options: { verbose: false },
			},
			{ root },
		);
		await env.start({
			signal: controller.signal,
			productionBuild: false,
			watchdog: false,
		});
		expect(await findWorker(root, "jobs")).toBeDefined();
		if (cancel) controller.abort();
		else await env.stop();
		await until(async () => !(await findWorker(root, "jobs")), {
			what: "the worker to be stopped",
			timeoutMs: 3_000,
		});
	}
});

/** A worker that is already gone when its claim checks on it. */
function exitedChild(): AppChild {
	const child = Object.assign(new EventEmitter(), {
		pid: 2 ** 22,
		exitCode: 3,
		signalCode: null,
	});
	queueMicrotask(() => child.emit("spawn"));
	return child as unknown as AppChild;
}

it("hands a non-essential worker that died while being claimed to the supervisor", async () => {
	const root = fixture();
	await expect(
		spawnOwnedWorker(root, "jobs", exitedChild, undefined, {
			allowEarlyExit: false,
		}),
	).rejects.toThrow('Worker "jobs" exited before process startup');
	const child = await spawnOwnedWorker(root, "jobs", exitedChild, undefined, {
		allowEarlyExit: true,
	});
	expect(child.exitCode).toBe(3);
	expect(await findWorker(root, "jobs")).toBeUndefined();

	// The supervisor reports its exit although it never sees an `exit` event.
	const exits: (number | null | undefined)[] = [];
	const session = new AppSupervision(
		{
			jobs: {
				optional: true,
				worker: true,
				checked: false,
				attached: false,
				port: undefined,
				extraPorts: [],
				graceMs: undefined,
				stopDescendants: false,
				startAfter: undefined,
			},
		},
		{
			onPhase: (_name, life) => {
				if (life.phase === "down") exits.push(life.end?.exit?.code);
			},
		},
	);
	try {
		await session.register("jobs", child);
		await Bun.sleep(0);
		expect(exits).toEqual([3]);
		expect(session.controller.signal.aborted).toBe(false);
	} finally {
		session.dispose();
	}
});

it("says a running worker whose identity cannot be read was not claimed, not that it exited", async () => {
	const root = fixture();
	// Still running, by every account the claim has, but no process by that
	// pid can be inspected: it is above any pid the system hands out.
	const unreadable = () => {
		const child = Object.assign(new EventEmitter(), {
			pid: 2 ** 22,
			exitCode: null,
			signalCode: null,
		});
		queueMicrotask(() => child.emit("spawn"));
		return child as unknown as AppChild;
	};
	const refusal = await spawnOwnedWorker(root, "jobs", unreadable, undefined, {
		allowEarlyExit: false,
	}).then(
		() => "",
		(error: Error) => error.message,
	);
	expect(refusal).not.toContain("exited");
	expect(refusal).toContain(`Worker "jobs" (pid ${2 ** 22})`);
	expect(refusal).toContain("could not be inspected");
	expect(await findWorker(root, "jobs")).toBeUndefined();
});

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/** `real`, but reporting `spawn` only once it has exited: it died while being claimed. */
function deadOnArrival(real: ChildProcess): AppChild {
	const child = new EventEmitter();
	for (const key of ["pid", "exitCode", "signalCode"] as const)
		Object.defineProperty(child, key, { get: () => real[key] });
	// It may be gone before the claim's lock is taken and this is called.
	if (real.exitCode !== null || real.signalCode !== null)
		queueMicrotask(() => child.emit("spawn"));
	else real.once("exit", () => child.emit("spawn"));
	return child as unknown as AppChild;
}

it("stops what a worker that died while being claimed left running", async () => {
	const root = fixture();
	const real = spawn("sh", ["-c", "sleep 60 & echo $!; exit 3"], {
		detached: true,
		stdio: ["ignore", "pipe", "ignore"],
	});
	const descendant = new Promise<number>((resolve) =>
		real.stdout?.once("data", (data) => resolve(Number(String(data).trim()))),
	);
	const child = await spawnOwnedWorker(
		root,
		"jobs",
		() => deadOnArrival(real),
		undefined,
		{ allowEarlyExit: true },
	);
	expect(child.exitCode).toBe(3);
	expect(alive(await descendant)).toBe(false);
});

it("hands back a non-essential worker that died while its claim was written", async () => {
	const root = fixture();
	const real = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
	const registryFile = join(root, ".buncargo", "workers.json");
	// Exits the moment its claim reaches the disk.
	let exitCode: number | null = null;
	const child = Object.defineProperties(new EventEmitter(), {
		pid: { get: () => real.pid },
		exitCode: {
			get: () => {
				if (existsSync(registryFile)) exitCode = 3;
				return exitCode;
			},
		},
		signalCode: { value: null },
	});

	const handed = await spawnOwnedWorker(
		root,
		"jobs",
		() => {
			queueMicrotask(() => child.emit("spawn"));
			return child as unknown as AppChild;
		},
		undefined,
		{ allowEarlyExit: true },
	);
	expect(handed.exitCode).toBe(3);
	expect(await findWorker(root, "jobs")).toBeUndefined();
	if (existsSync(registryFile))
		expect(readFileSync(registryFile, "utf8")).not.toContain('"jobs"');
	await until(() => real.exitCode !== null || real.signalCode !== null, {
		what: "the real worker to exit",
		timeoutMs: 1_000,
	});
});

// macOS reads identities through a `ps` that can time out: a worker it cannot
// read may still run, and dropping its claim started a second copy.
it("keeps a claim whose identity cannot be read, and refuses its name", () => {
	const jobs = { name: "jobs", pid: 101, identity: "v2:jobs" };
	const mail = { name: "mail", pid: 102, identity: "v2:mail" };
	const gone = { name: "gone", pid: 103, identity: "v2:gone" };
	const checks = ["unreadable", "match", "mismatch"] as const;

	expect(decideWorkerClaim([jobs, mail, gone], checks, "other")).toEqual({
		kind: "claim",
		standing: [jobs, mail],
	});
	expect(decideWorkerClaim([jobs, mail, gone], checks, "jobs")).toEqual({
		kind: "held",
		holder: jobs,
		check: "unreadable",
	});
	expect(decideWorkerClaim([jobs, mail, gone], checks, "gone")).toEqual({
		kind: "claim",
		standing: [jobs, mail],
	});
});

it("skips recorded workers whose pid or identity is malformed", async () => {
	const root = fixture();
	mkdirSync(join(root, ".buncargo"));
	const identity = readCurrentProcessIdentity() ?? "";
	const valid = { name: "mail", pid: process.pid, identity };
	writeFileSync(
		join(root, ".buncargo", "workers.json"),
		JSON.stringify({
			version: 1,
			workers: [
				{ name: "mail", pid: 1, identity },
				{ name: "mail", pid: 4242.5, identity },
				{ name: "mail", pid: String(process.pid), identity },
				{ name: "mail", pid: process.pid, identity: 7 },
				valid,
			],
		}),
	);
	expect(await findWorker(root, "mail")).toEqual(valid);
});
