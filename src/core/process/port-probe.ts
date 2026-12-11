import { abortableSleep } from "../deadline";

const BIND_PROBE_HOSTS = ["127.0.0.1", "::1", "0.0.0.0", "::"] as const;

export type BindProbeResult = "free" | "in-use" | "unprobeable";

/**
 * Probe `port` on loopback and wildcard addresses: `"in-use"` on
 * `EADDRINUSE`, `"unprobeable"` when binding is denied (`EACCES`/`EPERM`, e.g.
 * privileged ports `< 1024` as a non-root user) or no address bound, `"free"`
 * otherwise.
 */
export function probePortBind(port: number): BindProbeResult {
	let bound = false;
	for (const hostname of BIND_PROBE_HOSTS) {
		try {
			Bun.listen({ hostname, port, socket: { data() {} } }).stop(true);
			bound = true;
		} catch (error) {
			const code = (error as { code?: string }).code;
			if (code === "EADDRINUSE") return "in-use";
			if (code === "EACCES" || code === "EPERM") return "unprobeable";
		}
	}
	return bound ? "free" : "unprobeable";
}

/**
 * Whether this process could listen on `port` right now.
 *
 * Every address is tried because they do not block each other: a listener on
 * `0.0.0.0` still lets `127.0.0.1` bind, and the reverse. Only `EADDRINUSE`
 * counts as busy; an address the machine lacks (IPv6 turned off) or a
 * privileged port this user cannot bind (`EACCES`) says nothing.
 */
export function canBindPort(port: number): boolean {
	return probePortBind(port) !== "in-use";
}

export interface PortReleaseWait {
	timeoutMs: number;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
	canBind?: (port: number) => boolean;
}

/**
 * Wait, up to `timeoutMs`, until every port binds. Resolves with the ports
 * still held at the deadline. A free port costs one bind probe and no wait.
 */
export async function waitForPortsReleased(
	ports: readonly number[],
	{
		timeoutMs,
		canBind = canBindPort,
		sleep = abortableSleep,
		now = performance.now.bind(performance),
	}: PortReleaseWait,
): Promise<number[]> {
	const deadline = now() + timeoutMs;
	let held = ports.filter((port) => !canBind(port));
	let delayMs = 10;
	while (held.length > 0 && now() < deadline) {
		await sleep(Math.min(delayMs, Math.max(0, deadline - now())));
		held = held.filter((port) => !canBind(port));
		delayMs = Math.min(100, delayMs * 2);
	}
	return held;
}
