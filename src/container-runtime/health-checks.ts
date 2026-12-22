import { typedSwitch } from "hanzio";
import { withDeadline } from "../core/deadline";
import { isTcpPortOpen } from "../core/tcp-probe";
import type { BuiltInHealthCheck, HealthCheckFn } from "../types";
import { probeContainerPort } from "./containers";
import type { ContainerRuntimeAdapter } from "./types";

interface HealthCheckContext {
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

/** Send `request` to the published port, and read until `parse` can tell. */
function probeWireProtocol(options: {
	port: number;
	request: Uint8Array;
	parse: (buf: Uint8Array) => boolean | undefined;
	terminate?: Uint8Array;
	signal?: AbortSignal;
}): Promise<boolean> {
	const { port, request, parse, terminate, signal } = options;

	return new Promise((resolve) => {
		if (signal?.aborted) return resolve(false);

		let settled = false;
		let received = Buffer.alloc(0);
		let connection: Bun.Socket | undefined;

		const finish = (ready: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", fail);
			try {
				if (ready && terminate) connection?.write(terminate);
				connection?.end();
			} catch {
				// Socket may already be closed.
			}
			resolve(ready);
		};
		const fail = () => finish(false);
		const timer = setTimeout(fail, PROBE_TIMEOUT_MS);
		signal?.addEventListener("abort", fail, { once: true });

		Bun.connect({
			hostname: "127.0.0.1",
			port,
			socket: {
				open(socket) {
					// Given up on while it was still connecting.
					if (settled) {
						socket.end();
						return;
					}
					connection = socket;
					socket.write(request);
				},
				data(_socket, chunk) {
					received = Buffer.concat([received, chunk]);
					const verdict = parse(received);
					if (verdict !== undefined) finish(verdict);
				},
				close: fail,
				end: fail,
				error: fail,
				connectError: fail,
			},
		}).catch(fail);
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

	const execInService = (command: string[], signal?: AbortSignal) =>
		runtime.exec({
			signal,
			timeoutMs: PROBE_TIMEOUT_MS,
			projectName,
			serviceName,
			command,
			root,
		});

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
