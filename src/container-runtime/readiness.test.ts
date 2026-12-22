import { describe, expect, it } from "bun:test";
import { resolveService } from "../config/resolve";
import { exponentialBackoff, fixedBackoff } from "../core/deadline";
import type { ServiceConfig } from "../types";
import {
	fakeAppleRuntime,
	fakeRuntime,
	runtimeContainer,
} from "./fake-runtime.testing";
import {
	createBuiltInHealthCheck,
	parsePgStartupReply,
	parseRedisPingReply,
} from "./health-checks";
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

describe("waitForService failure reporting", () => {
	it("aborts as soon as the container is reported gone", async () => {
		const runtime = stubRuntime("postgres", {
			state: "exited",
			exitCode: 1,
			logTail: "initdb: error: directory is not empty",
		});

		const startedAt = Date.now();
		const error = await pollServiceReadiness(
			"postgres",
			resolveService("postgres", { ...NEVER_READY, healthTimeout: 1000 }),
			5433,
			{
				runtime,
				projectName: "app-main",
				backoff: fixedBackoff(5),
			},
		).catch((thrown: Error) => thrown);

		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("postgres");
		expect((error as Error).message).toContain("exited");
		expect((error as Error).message).toContain("exit code 1");
		expect((error as Error).message).toContain("directory is not empty");
		// 200 attempts would have been a full second; it gives up after ~8.
		expect(Date.now() - startedAt).toBeLessThan(400);
	});

	it("fails a crash-looping service before its timeout, saying it keeps crashing", async () => {
		const runtime = stubRuntime("search", {
			state: "restarting",
			exitCode: 1,
			logTail: "typesense: bad api key",
		});

		const error = await pollServiceReadiness(
			"search",
			resolveService("search", { ...NEVER_READY, healthTimeout: 2000 }),
			8108,
			{
				runtime,
				projectName: "app-main",
				backoff: fixedBackoff(1),
			},
		).catch((thrown: Error) => thrown);

		const message = (error as Error).message;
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
		const runtime = stubRuntime("postgres", { state: "running", logTail: "" });

		const error = await pollServiceReadiness(
			"postgres",
			resolveService("postgres", {
				port: 5432,
				healthCheck: "tcp",
				healthTimeout: 15,
			}),
			5433,
			{
				runtime,
				projectName: "app-main",
				backoff: fixedBackoff(5),
			},
		).catch((thrown: Error) => thrown);

		const message = (error as Error).message;
		expect(message).toContain("Apple container");
		expect(message).toContain("5433");
		expect(message).toContain("tcp");
		expect(message).toContain("running");
	});

	it("still fails cleanly when the runtime cannot diagnose", async () => {
		const runtime = stubRuntime("postgres", undefined);

		const error = await pollServiceReadiness(
			"postgres",
			resolveService("postgres", { ...NEVER_READY, healthTimeout: 15 }),
			5433,
			{
				runtime,
				projectName: "app-main",
				backoff: fixedBackoff(5),
			},
		).catch((thrown: Error) => thrown);

		expect((error as Error).message).toContain("No container was found");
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

		await pollServiceReadiness(
			"postgres",
			resolveService("postgres", { ...NEVER_READY, healthTimeout: 20 }),
			5433,
			{
				runtime,
				projectName: "app-main",
				backoff: fixedBackoff(5),
			},
		).catch(() => {});

		// Four attempts is under the interval, so only the timeout path asks.
		expect(calls).toBe(1);
	});
});

/**
 * A `docker compose exec pg_isready` costs seconds, and it is the same probe
 * the generated compose healthcheck already runs, so a runtime reporting the
 * container healthy has answered the question. The host-side probes cost
 * nothing and additionally prove the port is published, so they always run.
 */
describe("runtimeAnsweredReadiness", () => {
	it("accepts a healthy container for an in-container probe", () => {
		expect(
			runtimeAnsweredReadiness(
				resolveService("svc", { port: 5432, healthCheck: "pg_isready" }),
				true,
			),
		).toBe(true);
		expect(
			runtimeAnsweredReadiness(
				resolveService("svc", { port: 6379, healthCheck: "redis-cli" }),
				true,
			),
		).toBe(true);
	});

	it("still probes host-side checks, which prove the port is published", () => {
		expect(
			runtimeAnsweredReadiness(
				resolveService("svc", { port: 8025, healthCheck: "tcp" }),
				true,
			),
		).toBe(false);
		expect(
			runtimeAnsweredReadiness(
				resolveService("svc", { port: 8123, healthCheck: "http" }),
				true,
			),
		).toBe(false);
	});

	// The runtime's healthcheck is ours; a user's function is not, so a healthy
	// container says nothing about it.
	it("still runs a custom health check", () => {
		expect(
			runtimeAnsweredReadiness(
				resolveService("svc", { port: 5432, healthCheck: async () => true }),
				true,
			),
		).toBe(false);
	});

	it("only a positive report counts", () => {
		const config = resolveService("svc", {
			port: 5432,
			healthCheck: "pg_isready",
		});
		expect(runtimeAnsweredReadiness(config, false)).toBe(false);
		expect(runtimeAnsweredReadiness(config, undefined)).toBe(false);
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
			return [
				runtimeContainer({
					state: current.state,
					...(current.exitCode === undefined
						? {}
						: { exitCode: current.exitCode }),
					labels: { project: "demo", service: "worker" },
				}),
			];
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
				projectName: "demo",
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
		const error = await pollServiceReadiness(
			"worker",
			resolveService("worker", { kind: "job", rerun: "always" }),
			undefined,
			{ runtime, projectName: "demo", backoff: fixedBackoff(1) },
		).catch((thrown: Error) => thrown);
		expect((error as Error).message).toContain("exit code 3");
		expect((error as Error).message).toContain("FATAL: boom");
		expect(diagnoses()).toBe(1);
	});
});

describe("service readiness deadlines", () => {
	it("bounds an uncooperative custom callback by elapsed time", async () => {
		let probeSignal: AbortSignal | undefined;
		const start = performance.now();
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
		expect(performance.now() - start).toBeLessThan(400);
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

describe("runtime health overrides", () => {
	it("runs the configured probe when raw Compose overrides container health", () => {
		expect(
			runtimeAnsweredReadiness(
				resolveService("svc", {
					port: 5432,
					healthCheck: "pg_isready",
					docker: { healthcheck: { test: ["CMD", "true"] } },
				}),
				true,
			),
		).toBe(false);
		expect(
			runtimeAnsweredReadiness(
				resolveService("svc", {
					port: 5432,
					healthCheck: "pg_isready",
					docker: {
						kind: "preset",
						preset: "postgres",
						service: { healthcheck: { test: ["CMD", "true"] } },
					},
				}),
				true,
			),
		).toBe(false);
	});
});

describe("the tcp health check", () => {
	function listen() {
		return Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: { data() {} },
		});
	}

	/** A runtime that lists `api` at 127.0.0.1, its host port mapped to `target`. */
	function addressedRuntime(hostPort: number, target: number) {
		return fakeAppleRuntime({
			containers: async () => [
				runtimeContainer({
					ports: [hostPort],
					targetPorts: { [hostPort]: target },
					address: "127.0.0.1",
					labels: { project: "test", service: "api" },
				}),
			],
		});
	}

	it("connects to the container's own address where published ports cannot be trusted", async () => {
		// The host port accepts, as Apple's forwarder does, but nothing listens
		// on the container port behind it.
		const forwarder = listen();
		const closed = listen();
		const closedPort = closed.port;
		closed.stop(true);
		try {
			const check = createBuiltInHealthCheck("tcp", "api", {
				runtime: addressedRuntime(forwarder.port, closedPort),
				projectName: "test",
			});
			expect(await check(forwarder.port)).toBe(false);
		} finally {
			forwarder.stop(true);
		}
	});

	it("passes once the service listens behind the published port", async () => {
		const service = listen();
		try {
			const check = createBuiltInHealthCheck("tcp", "api", {
				runtime: addressedRuntime(1, service.port),
				projectName: "test",
			});
			expect(await check(1)).toBe(true);
		} finally {
			service.stop(true);
		}
	});

	it("connects to the host port where the runtime trusts it", async () => {
		const server = listen();
		try {
			const check = createBuiltInHealthCheck("tcp", "api", {
				runtime: fakeRuntime(),
				projectName: "test",
			});
			expect(await check(server.port)).toBe(true);
		} finally {
			server.stop(true);
		}
	});
});

describe("host-side Postgres and Redis wire probes", () => {
	function pgErrorPacket(sqlstate: string): Uint8Array {
		const fields = Buffer.from(`SFATAL\0C${sqlstate}\0Mmsg\0\0`, "ascii");
		const packet = new Uint8Array(5 + fields.length);
		packet[0] = 0x45; // 'E'
		new DataView(packet.buffer).setInt32(1, 4 + fields.length, false);
		packet.set(fields, 5);
		return packet;
	}

	it("interprets Postgres StartupMessage responses accurately", () => {
		// AuthenticationOk ('R') -> ready
		expect(
			parsePgStartupReply(new Uint8Array([0x52, 0, 0, 0, 8, 0, 0, 0, 0])),
		).toBe(true);
		// Starting up / shutting down SQLSTATEs -> not ready
		expect(parsePgStartupReply(pgErrorPacket("57P03"))).toBe(false);
		expect(parsePgStartupReply(pgErrorPacket("57P01"))).toBe(false);
		expect(parsePgStartupReply(pgErrorPacket("57P02"))).toBe(false);
		// Auth/db errors prove Postgres is accepting connections -> ready
		expect(parsePgStartupReply(pgErrorPacket("28P01"))).toBe(true);
		expect(parsePgStartupReply(pgErrorPacket("3D000"))).toBe(true);
		// Truncated ErrorResponse requests more chunks
		expect(
			parsePgStartupReply(pgErrorPacket("57P03").subarray(0, 6)),
		).toBeUndefined();
	});

	it("interprets Redis PING responses accurately", () => {
		const enc = (text: string) => new TextEncoder().encode(text);
		expect(parseRedisPingReply(enc("+PONG\r\n"))).toBe(true);
		expect(
			parseRedisPingReply(enc("-NOAUTH Authentication required.\r\n")),
		).toBe(true);
		expect(parseRedisPingReply(enc("-LOADING Redis is loading\r\n"))).toBe(
			false,
		);
		expect(parseRedisPingReply(enc("+PO"))).toBeUndefined();
	});

	it("probes Postgres over TCP without exec when hostPortProbe is true, rejecting 57P03 until ready", async () => {
		let execCalls = 0;
		let ready = false;
		let seenStartup = "";
		const server = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				data(socket, chunk) {
					seenStartup += Buffer.from(chunk).toString("utf8");
					if (!ready) {
						socket.write(pgErrorPacket("57P03"));
						socket.end();
						return;
					}
					socket.write(new Uint8Array([0x52, 0, 0, 0, 8, 0, 0, 0, 0]));
					socket.end();
				},
			},
		});
		try {
			const check = createBuiltInHealthCheck("pg_isready", "postgres", {
				runtime: fakeRuntime({
					exec: async () => {
						execCalls++;
						return true;
					},
				}),
				projectName: "test",
				credentials: { user: "appuser", database: "appdb" },
			});
			expect(await check(server.port)).toBe(false);
			ready = true;
			expect(await check(server.port)).toBe(true);
			expect(execCalls).toBe(0);
			expect(seenStartup).toContain("appuser");
			expect(seenStartup).toContain("appdb");
		} finally {
			server.stop(true);
		}
	});

	it("falls back to execInService with configured user when hostPortProbe is false", async () => {
		const commands: string[][] = [];
		const check = createBuiltInHealthCheck("pg_isready", "postgres", {
			runtime: fakeAppleRuntime({
				exec: async (request) => {
					commands.push(request.command);
					return true;
				},
			}),
			projectName: "test",
			credentials: { user: "custom_user" },
		});
		expect(await check(5432)).toBe(true);
		expect(commands).toEqual([
			["pg_isready", "-h", "127.0.0.1", "-U", "custom_user"],
		]);
	});

	it("probes Redis over TCP without exec when hostPortProbe is true", async () => {
		let execCalls = 0;
		let mode: "loading" | "pong" | "noauth" = "loading";
		const server = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				data(socket) {
					const reply =
						mode === "loading"
							? "-LOADING Redis is loading\r\n"
							: mode === "pong"
								? "+PONG\r\n"
								: "-NOAUTH Authentication required.\r\n";
					socket.write(reply);
					socket.end();
				},
			},
		});
		try {
			const check = createBuiltInHealthCheck("redis-cli", "redis", {
				runtime: fakeRuntime({
					exec: async () => {
						execCalls++;
						return true;
					},
				}),
				projectName: "test",
			});
			expect(await check(server.port)).toBe(false);
			mode = "pong";
			expect(await check(server.port)).toBe(true);
			mode = "noauth";
			expect(await check(server.port)).toBe(true);
			expect(execCalls).toBe(0);
		} finally {
			server.stop(true);
		}
	});

	it("spaces its polls by the backoff it is given", async () => {
		const times: number[] = [];
		await pollServiceReadiness(
			"db",
			resolveService("db", {
				port: 5432,
				healthTimeout: 2000,
				healthCheck: async () => {
					times.push(performance.now());
					return times.length >= 4;
				},
			}),
			5432,
			{
				runtime: fakeRuntime(),
				projectName: "test",
				backoff: exponentialBackoff({ initialMs: 10, maxMs: 60 }),
			},
		);
		expect(times).toHaveLength(4);
		const gap1 = (times[1] ?? 0) - (times[0] ?? 0);
		const gap3 = (times[3] ?? 0) - (times[2] ?? 0);
		// Third gap (40ms target) is larger than first gap (10ms target).
		expect(gap3).toBeGreaterThan(gap1);
	});
});
