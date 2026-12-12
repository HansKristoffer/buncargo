import { typedSwitch } from "hanzio";
import { withDeadline } from "../core/deadline";
import { isTcpPortOpen } from "../core/tcp-probe";
import type { BuiltInHealthCheck, HealthCheckFn } from "../types";
import { probeContainerPort } from "./containers";
import type { ContainerRuntimeAdapter } from "./types";

export interface HealthCheckContext {
	runtime: Pick<
		ContainerRuntimeAdapter,
		"containers" | "exec" | "capabilities"
	>;
	projectName: string;
	root?: string;
	credentials?: { user?: string; database?: string };
}

const PROBE_TIMEOUT_MS = 2000;
const PG_PROTOCOL_V3 = 196_608;
const PG_TERMINATE = new Uint8Array([0x58, 0, 0, 0, 4]);
const PG_UNAVAILABLE_SQLSTATES = new Set(["57P01", "57P02", "57P03"]);
const REDIS_PING = new TextEncoder().encode("*1\r\n$4\r\nPING\r\n");

function buildPgStartupMessage(user: string, database: string): Uint8Array {
	const payload = Buffer.from(
		`user\0${user}\0database\0${database}\0\0`,
		"utf8",
	);
	const message = new Uint8Array(8 + payload.length);
	const view = new DataView(message.buffer);
	view.setInt32(0, message.length, false);
	view.setInt32(4, PG_PROTOCOL_V3, false);
	message.set(payload, 8);
	return message;
}

function extractPgErrorSqlstate(body: Uint8Array): string | undefined {
	let offset = 0;
	while (offset < body.length) {
		const fieldType = body[offset++];
		if (fieldType === 0) break;
		const nul = body.indexOf(0, offset);
		if (nul === -1) break;
		if (fieldType === 0x43) {
			return Buffer.from(body.subarray(offset, nul)).toString("ascii");
		}
		offset = nul + 1;
	}
	return undefined;
}

/**
 * Decide whether a Postgres server reply to `StartupMessage` means the server
 * accepts connections. Returns `undefined` when an `ErrorResponse` is still
 * incomplete across chunks.
 */
export function parsePgStartupReply(buf: Uint8Array): boolean | undefined {
	if (buf.length === 0) return undefined;
	const tag = buf[0];
	// 'R' (Authentication*), 'Z' (ReadyForQuery), 'S' (ParameterStatus), 'K' (BackendKeyData)
	if (tag === 0x52 || tag === 0x5a || tag === 0x53 || tag === 0x4b) {
		return true;
	}
	if (tag === 0x45) {
		if (buf.length < 5) return undefined;
		const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
		const bodyLen = view.getInt32(1, false);
		if (bodyLen < 4 || bodyLen > 65_536) return false;
		const totalLen = 1 + bodyLen;
		if (buf.length < totalLen) return undefined;
		const sqlstate = extractPgErrorSqlstate(buf.subarray(5, totalLen));
		if (sqlstate === undefined) return false;
		return !PG_UNAVAILABLE_SQLSTATES.has(sqlstate);
	}
	return false;
}

/**
 * Decide whether a Redis RESP reply to `PING` means the server is accepting
 * commands (`+PONG` or `-NOAUTH`; `-LOADING` stays pending). Returns
 * `undefined` until a newline arrives.
 */
export function parseRedisPingReply(buf: Uint8Array): boolean | undefined {
	const nl = buf.indexOf(0x0a);
	if (nl === -1) return buf.length > 512 ? false : undefined;
	const line = Buffer.from(buf.subarray(0, nl))
		.toString("utf8")
		.replace(/\r$/, "");
	return line === "+PONG" || line.startsWith("-NOAUTH");
}

async function probeWireProtocol(options: {
	port: number;
	request: Uint8Array;
	parse: (buf: Uint8Array) => boolean | undefined;
	terminate?: Uint8Array;
	timeoutMs: number;
	signal?: AbortSignal;
}): Promise<boolean> {
	const { port, request, parse, terminate, timeoutMs, signal } = options;
	if (signal?.aborted) return false;

	return new Promise<boolean>((resolve) => {
		let settled = false;
		let received: Uint8Array = new Uint8Array(0);
		let activeSocket:
			{ write(data: Uint8Array): number; end(): void } | undefined;

		const finish = (ready: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			if (activeSocket) {
				try {
					if (ready && terminate) activeSocket.write(terminate);
					activeSocket.end();
				} catch {
					// Socket may already be closed.
				}
			}
			resolve(ready);
		};

		const onAbort = () => finish(false);
		const timer = setTimeout(() => finish(false), timeoutMs);
		signal?.addEventListener("abort", onAbort, { once: true });

		void Bun.connect({
			hostname: "127.0.0.1",
			port,
			socket: {
				open(socket) {
					if (settled) {
						socket.end();
						return;
					}
					activeSocket = socket;
					socket.write(request);
				},
				data(socket, chunk) {
					if (settled) return;
					activeSocket = socket;
					const next = new Uint8Array(received.length + chunk.length);
					next.set(received);
					next.set(chunk, received.length);
					received = next;
					const verdict = parse(received);
					if (verdict !== undefined) finish(verdict);
				},
				close() {
					finish(false);
				},
				end() {
					finish(false);
				},
				error() {
					finish(false);
				},
				connectError() {
					finish(false);
				},
			},
		}).then(
			(socket) => {
				activeSocket = socket;
				if (settled) socket.end();
			},
			() => finish(false),
		);
	});
}

/**
 * Create a health check function from a built-in type.
 *
 * When the runtime publishes trustworthy host ports (`capabilities.hostPortProbe`),
 * `pg_isready` and `redis-cli` speak the Postgres/Redis wire protocols directly
 * over `127.0.0.1:<port>` with zero subprocesses. Backends without trustworthy
 * host-port probes fall back to `runtime.exec` inside the container.
 */
export function createBuiltInHealthCheck(
	type: BuiltInHealthCheck,
	serviceName: string,
	context: HealthCheckContext,
): HealthCheckFn {
	const { runtime, projectName, root, credentials } = context;

	async function execInService(
		command: string[],
		signal?: AbortSignal,
	): Promise<boolean> {
		const request = {
			signal,
			timeoutMs: PROBE_TIMEOUT_MS,
			projectName,
			serviceName,
			command,
			root,
		};
		return runtime.exec(request);
	}

	return typedSwitch(type, {
		// Ignore the socket-only bootstrap server used while the image initializes.
		pg_isready: () => {
			const user = credentials?.user ?? "postgres";
			const database = credentials?.database ?? user;
			const startup = buildPgStartupMessage(user, database);
			return async (port, signal) =>
				runtime.capabilities.hostPortProbe
					? probeWireProtocol({
							port,
							request: startup,
							parse: parsePgStartupReply,
							terminate: PG_TERMINATE,
							timeoutMs: PROBE_TIMEOUT_MS,
							signal,
						})
					: execInService(
							["pg_isready", "-h", "127.0.0.1", "-U", user],
							signal,
						);
		},

		"redis-cli": () => async (port, signal) =>
			runtime.capabilities.hostPortProbe
				? probeWireProtocol({
						port,
						request: REDIS_PING,
						parse: parseRedisPingReply,
						timeoutMs: PROBE_TIMEOUT_MS,
						signal,
					})
				: execInService(["redis-cli", "ping"], signal),

		http: () => async (port, signal) => {
			try {
				return await withDeadline(
					async (probeSignal) => {
						const response = await fetch(`http://localhost:${port}/`, {
							signal: probeSignal,
						});
						const ready = response.ok || response.status === 404;
						await response.body?.cancel();
						return ready;
					},
					PROBE_TIMEOUT_MS,
					signal,
				);
			} catch {
				return false;
			}
		},

		tcp: () => async (port, signal) =>
			runtime.capabilities.hostPortProbe
				? isTcpPortOpen(port, "127.0.0.1", 1000, signal)
				: probeContainerPort(runtime, {
						signal,
						timeoutMs: 1000,
						projectName,
						serviceName,
						hostPort: port,
					}),
	});
}
