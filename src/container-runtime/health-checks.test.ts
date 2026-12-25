import { describe, expect, it } from "bun:test";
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
});
