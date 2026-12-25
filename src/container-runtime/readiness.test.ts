import { describe, expect, it } from "bun:test";
import { resolveService } from "../config/resolve";
import { fixedBackoff } from "../core/deadline";
import type { ServiceConfig } from "../types";
import {
	fakeAppleRuntime,
	fakeRuntime,
	runtimeContainer,
} from "./fake-runtime.testing";
import {
	pollServiceReadiness,
	readinessPlan,
	runtimeAnsweredReadiness,
	waitForAllServices,
	waitForService,
} from "./readiness";
import type { ContainerRuntimeAdapter, ServiceDiagnosis } from "./types";

/**
 * A runtime whose service container sits in one state and never becomes
 * healthy, so every test here exercises the failure path the diagnosis exists
 * for. `onList` sees each listing, `onLogs` each log fetch.
 */
function stubRuntime(
	service: string,
	diagnosis: ServiceDiagnosis | undefined,
	hooks: { onList?: () => void; onLogs?: () => void } = {},
): ContainerRuntimeAdapter {
	return fakeAppleRuntime({
		containers: async () => {
			hooks.onList?.();
			if (!diagnosis) return [];
			return [serviceContainer(service, diagnosis.state, diagnosis.exitCode)];
		},
		logs: async () => {
			hooks.onLogs?.();
			return diagnosis?.logTail ?? "";
		},
	});
}

/** A service's container in the project these tests wait on. */
function serviceContainer(service: string, state: string, exitCode?: number) {
	return runtimeContainer({
		state,
		...(exitCode === undefined ? {} : { exitCode }),
		labels: { project: "app-main", service },
	});
}

const NEVER_READY: ServiceConfig = {
	port: 5432,
	healthCheck: async () => false,
};

describe("waitForAllServices", () => {
	it("shares only ongoing listings and keeps the original adapter as the receiver", async () => {
		let listings = 0;
		let receiver: unknown;
		const runtime = Object.freeze(
			fakeAppleRuntime({
				async containers() {
					listings++;
					return [
						serviceContainer("worker", "running"),
						serviceContainer("queue", "running"),
					];
				},
				async exec() {
					receiver = this;
					return true;
				},
			}),
		);
		const services = {
			worker: resolveService("worker", {}),
			queue: resolveService("queue", {}),
			db: resolveService("db", { port: 5432, healthCheck: "pg_isready" }),
		};
		const check = () =>
			waitForAllServices(
				services,
				{ db: 5432 },
				{
					runtime,
					projectName: "app-main",
					verbose: false,
				},
			);
		await check();
		expect(receiver).toBe(runtime);
		expect(listings).toBe(1);
		await check();
		expect(listings).toBe(2);
	});

	it("cancels the shared listing even when a runtime ignores the signal", async () => {
		const cancel = new AbortController();
		let listing: AbortSignal | undefined;
		const runtime = fakeRuntime({
			containers(signal) {
				listing = signal;
				cancel.abort(new Error("stop waiting"));
				return new Promise(() => {});
			},
		});
		const waiting = waitForAllServices(
			{ worker: resolveService("worker", {}) },
			{},
			{
				runtime,
				projectName: "app-main",
				signal: cancel.signal,
				verbose: false,
			},
		);
		await expect(waiting).rejects.toThrow("stop waiting");
		expect(listing?.aborted).toBe(true);
	});
});

/** The message a service's wait on port 5433 fails with. */
async function pollError(
	name: string,
	config: ServiceConfig,
	runtime: ContainerRuntimeAdapter,
): Promise<string> {
	const failure = await pollServiceReadiness(
		name,
		resolveService(name, config),
		5433,
		{ runtime, projectName: "app-main", backoff: fixedBackoff(5) },
	).catch((thrown: Error) => thrown);
	return failure?.message ?? "";
}

describe("waitForService failure reporting", () => {
	it("aborts as soon as the container is reported gone", async () => {
		const runtime = stubRuntime("postgres", {
			state: "exited",
			exitCode: 1,
			logTail: "initdb: error: directory is not empty",
		});

		const message = await pollError(
			"postgres",
			{ ...NEVER_READY, healthTimeout: 1000 },
			runtime,
		);

		expect(message).toContain("postgres");
		expect(message).toContain("exited");
		expect(message).toContain("exit code 1");
		expect(message).toContain("directory is not empty");
	});

	it("fails a crash-looping service before its timeout, saying it keeps crashing", async () => {
		const runtime = stubRuntime("search", {
			state: "restarting",
			exitCode: 1,
			logTail: "typesense: bad api key",
		});

		const message = await pollError(
			"search",
			{ ...NEVER_READY, healthTimeout: 2000 },
			runtime,
		);

		expect(message).toContain("keeps crashing");
		expect(message).toContain("restarting");
		expect(message).toContain("exit code 1");
		expect(message).toContain("bad api key");
	});

	it("gives a service that restarted once the chance to come up", async () => {
		let listings = 0;
		let ready = false;
		const runtime = stubRuntime(
			"search",
			{ state: "restarting", logTail: "" },
			{
				onList: () => {
					listings++;
					ready = true;
				},
			},
		);

		await pollServiceReadiness(
			"search",
			resolveService("search", {
				port: 8108,
				healthCheck: async () => ready,
				healthTimeout: 2000,
			}),
			8108,
			{ runtime, projectName: "app-main", backoff: fixedBackoff(1) },
		);

		expect(listings).toBe(1);
	});

	it("gives a service that restarted between runs the chance to come up", async () => {
		// An on-failure service waiting for its dependency: it exits, comes
		// back and runs a while, more than once, before it serves.
		const seen = ["restarting", "running", "restarting", "running"];
		let ready = false;
		const runtime = fakeAppleRuntime({
			containers: async () => {
				const state = seen.shift();
				if (state === undefined) {
					ready = true;
					return [serviceContainer("api", "running")];
				}
				return [serviceContainer("api", state, 1)];
			},
		});

		await pollServiceReadiness(
			"api",
			resolveService("api", {
				port: 8080,
				healthCheck: async () => ready,
				healthTimeout: 2000,
			}),
			8080,
			{ runtime, projectName: "app-main", backoff: fixedBackoff(1) },
		);

		expect(seen).toEqual([]);
	});

	it("names the runtime, port and probe when it times out instead", async () => {
		const message = await pollError(
			"postgres",
			{ port: 5432, healthCheck: "tcp", healthTimeout: 15 },
			stubRuntime("postgres", { state: "running", logTail: "" }),
		);

		expect(message).toContain("Apple container");
		expect(message).toContain("5433");
		expect(message).toContain("tcp");
		expect(message).toContain("running");
	});

	it("still fails cleanly when the runtime cannot diagnose", async () => {
		const message = await pollError(
			"postgres",
			{ ...NEVER_READY, healthTimeout: 15 },
			stubRuntime("postgres", undefined),
		);

		expect(message).toContain("No container was found");
	});

	it("does not diagnose before giving the container a chance to appear", async () => {
		let calls = 0;
		const runtime = stubRuntime(
			"postgres",
			{ state: "exited", logTail: "" },
			{
				onLogs: () => {
					calls++;
				},
			},
		);

		const message = await pollError(
			"postgres",
			{ ...NEVER_READY, healthTimeout: 20 },
			runtime,
		);

		// Four attempts is under the interval, so only the timeout path asks.
		expect(message).toContain("did not become ready");
		expect(calls).toBe(1);
	});
});

describe("runtimeAnsweredReadiness", () => {
	const PG = { port: 5432, healthCheck: "pg_isready" } as const;
	const healthcheck = { test: ["CMD", "true"] };

	it.each<[string, ServiceConfig, boolean | undefined, boolean]>([
		["a healthy Postgres", PG, true, true],
		["a healthy Redis", { port: 6379, healthCheck: "redis-cli" }, true, true],
		["an unhealthy container", PG, false, false],
		["no healthcheck verdict", PG, undefined, false],
		// Host-side checks also prove the port is published.
		["a tcp check", { port: 8025, healthCheck: "tcp" }, true, false],
		["an http check", { port: 8123, healthCheck: "http" }, true, false],
		[
			"the user's own check",
			{ port: 5432, healthCheck: async () => true },
			true,
			false,
		],
		[
			"a raw service's own healthcheck",
			{ ...PG, docker: { healthcheck } },
			true,
			false,
		],
		[
			"a preset's overridden healthcheck",
			{
				...PG,
				docker: {
					kind: "preset",
					preset: "postgres",
					service: { healthcheck },
				},
			},
			true,
			false,
		],
	])("%s", (_, config, healthy, answered) => {
		expect(
			runtimeAnsweredReadiness(resolveService("svc", config), healthy),
		).toBe(answered);
	});
});

describe("readinessPlan", () => {
	it("waits on the container itself when there is no port to probe", () => {
		expect(
			readinessPlan(
				resolveService("svc", { kind: "job", rerun: "always" }),
				undefined,
			).kind,
		).toBe("completion");
		expect(
			readinessPlan(resolveService("svc", { healthCheck: "tcp" }), undefined)
				.kind,
		).toBe("process");
	});

	it("skips the wait the runtime already answered, or nothing asks for", () => {
		const pg = resolveService("svc", { port: 5432, healthCheck: "pg_isready" });
		expect(readinessPlan(pg, 5432, true).kind).toBe("runtimeHealth");
		expect(readinessPlan(pg, 5432)).toEqual({
			kind: "probe",
			probe: "pg_isready",
			port: 5432,
		});
		expect(
			readinessPlan(resolveService("svc", { port: 80, healthCheck: false }), 80)
				.kind,
		).toBe("none");
	});
});

/**
 * A runtime with a listing whose service container moves through `states`,
 * one per listing, and counts the diagnoses: the only call that reads logs.
 */
function listingRuntime(states: { state: string; exitCode?: number }[]) {
	let diagnoses = 0;
	let listings = 0;
	const runtime = fakeAppleRuntime({
		logs: async () => {
			diagnoses++;
			return "FATAL: boom";
		},
		containers: async () => {
			listings++;
			const current = states.length > 1 ? states.shift() : states[0];
			if (!current) return [];
			return [serviceContainer("worker", current.state, current.exitCode)];
		},
	});
	return {
		runtime,
		diagnoses: () => diagnoses,
		listings: () => listings,
	};
}

describe("readiness logs", () => {
	it("reads a starting container from the listing without its logs", async () => {
		const { runtime, diagnoses, listings } = listingRuntime([
			{ state: "created" },
			{ state: "created" },
			{ state: "running" },
		]);
		await pollServiceReadiness(
			"worker",
			resolveService("worker", {}),
			undefined,
			{
				runtime,
				projectName: "app-main",
				backoff: fixedBackoff(1),
			},
		);
		expect(listings()).toBe(3);
		expect(diagnoses()).toBe(0);
	});

	it("fetches the logs once, when the container fails", async () => {
		const { runtime, diagnoses } = listingRuntime([
			{ state: "running" },
			{ state: "exited", exitCode: 3 },
		]);
		const message = await pollError(
			"worker",
			{ kind: "job", rerun: "always" },
			runtime,
		);
		expect(message).toContain("exit code 3");
		expect(message).toContain("FATAL: boom");
		expect(diagnoses()).toBe(1);
	});
});

describe("service readiness deadlines", () => {
	it("bounds an uncooperative custom callback by elapsed time", async () => {
		let probeSignal: AbortSignal | undefined;
		await expect(
			waitForService(
				"db",
				resolveService("db", {
					port: 5432,
					healthTimeout: 80,
					healthCheck: async (_port, signal) => {
						probeSignal = signal;
						return new Promise<boolean>(() => {});
					},
				}),
				5432,
				{ runtime: stubRuntime("db", undefined), projectName: "test" },
			),
		).rejects.toThrow("did not become ready");
		expect(probeSignal?.aborted).toBe(true);
	});

	it("includes time spent in slow probes in the total budget", async () => {
		const start = performance.now();
		await expect(
			pollServiceReadiness(
				"db",
				resolveService("db", {
					port: 5432,
					healthTimeout: 80,
					healthCheck: async () => {
						await new Promise((resolve) => setTimeout(resolve, 200));
						return false;
					},
				}),
				5432,
				{
					runtime: stubRuntime("db", undefined),
					projectName: "test",
					backoff: fixedBackoff(20),
				},
			),
		).rejects.toThrow("did not become ready");
		expect(performance.now() - start).toBeLessThan(350);
	});
});
