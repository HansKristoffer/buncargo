/**
 * Loopback HTTP / HTTPS `CONNECT` egress proxy owned by one run.
 *
 * Load it through `startEgressGuardProxy` in `index.ts`, which waits for the
 * first guarded run: the Node servers it imports cost about 10 ms.
 */

import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect, type Socket } from "node:net";
import type { ResolvedEgressGuardConfig } from "../../types";
import { type Clock, MONOTONIC_CLOCK } from "../clock";
import { listenLoopback } from "../connect/endpoint";
import {
	compileAllowRules,
	createGuardedEnvLedger,
	harmlessEgress,
	isLoopbackHost,
	normalizeHost,
} from "./rules";

export interface BlockedEgressEvent {
	readonly method: string;
	readonly host: string;
	readonly port: number;
	readonly mode: "block" | "warn";
}

export interface EgressGuardProxy {
	readonly port: number;
	readonly url: string;
	/**
	 * One guarded process's final `env` (`admin`, `task "routes"`): the hosts
	 * of its `allowHostsOf` URLs go through from now on, and a key of a
	 * client the guard cannot see is said (see {@link createGuardedEnvLedger}).
	 */
	learnEnv(
		process: string,
		env: Readonly<Record<string, string | undefined>>,
	): void;
	/**
	 * The run's processes have started: say each `allowHostsOf` key none of
	 * them resolved, once.
	 */
	settleEnvs(): void;
	close(): Promise<void>;
}

/** Where a proxied URL goes, or undefined for port 0. */
function targetOf(url: URL): { host: string; port: number } | undefined {
	const defaultPort = url.protocol === "https:" ? 443 : 80;
	const port = Number(url.port || defaultPort);
	return port === 0 ? undefined : { host: normalizeHost(url.hostname), port };
}

/** Parse a `CONNECT` authority (`host:port` or `[::1]:443`) into host + port. */
export function parseConnectAuthority(
	authority: string,
): { host: string; port: number } | undefined {
	const url = URL.parse(`https://${authority}`);
	return url ? targetOf(url) : undefined;
}

function blockedBody(host: string, port: number): string {
	return `Blocked by buncargo egressGuard: outbound connection to ${host}:${port} is not allowlisted. Add "${host}" to egressGuard.allow in dev.config.ts to permit it.\n`;
}

/** How every line about a call starts: what was done with it, and where it went. */
function describeEgress(event: BlockedEgressEvent): string {
	const action = event.mode === "block" ? "Blocked" : "Allowed (warn)";
	return `${action} outbound ${event.method} to ${event.host}:${event.port}`;
}

/** One-line summary of a blocked or warn-mode egress event for logs and warnings. */
export function formatBlockedEgress(event: BlockedEgressEvent): string {
	return `${describeEgress(event)} (add "${event.host}" to egressGuard.allow to permit)`;
}

/** How long repeats of one blocked `host:port` are counted before a line sums them up. */
const EGRESS_REPEAT_WINDOW_MS = 10_000;

/** What a run says about blocked calls; see {@link createBlockedEgressReporter}. */
export interface BlockedEgressReporter {
	report(event: BlockedEgressEvent): void;
	/** Say the repeats counted so far, as the proxy closes. */
	flush(): void;
}

/**
 * Says each blocked call through `say`, so a new block stands out among
 * repeats of old ones: a known harmless call ({@link harmlessEgress}) once per
 * host, every other `host:port` at once, then its repeats summed up in one
 * line per window until a window stays quiet.
 */
export function createBlockedEgressReporter(
	say: (line: string) => void,
	clock: Clock,
): BlockedEgressReporter {
	const harmlessSaid = new Set<string>();
	// Per `mode host:port`: the last event, its repeats in the open window,
	// and what cancels the window's end.
	const windows = new Map<
		string,
		{ event: BlockedEgressEvent; repeats: number; cancel: () => void }
	>();

	const sayRepeats = (event: BlockedEgressEvent, repeats: number) => {
		const seconds = EGRESS_REPEAT_WINDOW_MS / 1000;
		say(
			`${describeEgress(event)} again (×${repeats} within ${seconds}s; add "${event.host}" to egressGuard.allow to permit)`,
		);
	};

	const openWindow = (key: string, event: BlockedEgressEvent) => {
		const cancel = clock.setTimer(() => {
			windows.delete(key);
			if (open.repeats === 0) return;
			sayRepeats(open.event, open.repeats);
			openWindow(key, open.event);
		}, EGRESS_REPEAT_WINDOW_MS);
		const open = { event, repeats: 0, cancel };
		windows.set(key, open);
	};

	return {
		report(event) {
			const host = normalizeHost(event.host);
			const what = harmlessEgress(event.host);
			if (what !== undefined) {
				if (harmlessSaid.has(host)) return;
				harmlessSaid.add(host);
				say(
					`${describeEgress(event)}, ${what} (harmless; further calls to ${host} are not shown)`,
				);
				return;
			}

			const key = `${event.mode} ${host}:${event.port}`;
			const open = windows.get(key);
			if (open) {
				open.repeats += 1;
				open.event = event;
				return;
			}
			say(formatBlockedEgress(event));
			openWindow(key, event);
		},
		flush() {
			for (const open of windows.values()) {
				open.cancel();
				if (open.repeats > 0) sayRepeats(open.event, open.repeats);
			}
			windows.clear();
		},
	};
}

/**
 * Start the loopback egress proxy on `127.0.0.1:0`. `say` gets a line for each
 * call it blocked or let through with a warning, and for each guarded
 * process's env it warns about ({@link createGuardedEnvLedger}).
 */
export async function startEgressGuardProxy(
	guard: Pick<ResolvedEgressGuardConfig, "allow" | "allowHostsOf" | "mode">,
	say: (line: string) => void,
): Promise<EgressGuardProxy> {
	const reporter = createBlockedEgressReporter(say, MONOTONIC_CLOCK);
	const guardedEnvs = createGuardedEnvLedger(guard.allowHostsOf, say);
	const sockets = new Set<Socket>();
	// Hosts learned once the guarded processes' env is final (`allowHostsOf`):
	// exact names, kept out of `allow` so none is ever read as a pattern or port.
	const learned = new Set<string>();
	const matchesAllow = compileAllowRules(guard.allow);
	let boundPort = 0;

	/** Report a call the allowlist does not name; true when it must not go out. */
	const refuses = (method: string, host: string, port: number): boolean => {
		if (learned.has(normalizeHost(host)) || matchesAllow(host, port)) {
			return false;
		}
		reporter.report({ method, host, port, mode: guard.mode });
		return guard.mode === "block";
	};
	/** A call to the proxy itself, which would recurse. */
	const targetsSelf = (host: string, port: number): boolean =>
		isLoopbackHost(host) && port === boundPort;
	const trackSocket = (socket: Socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	};

	const server = createServer((req, res) => {
		const badRequest = (reason: string) => {
			res.writeHead(400, { "content-type": "text/plain" });
			res.end(`${reason}\n`);
		};

		const target = URL.parse(req.url ?? "");
		if (!target) return badRequest("Bad proxy request URL");
		if (target.protocol !== "http:" && target.protocol !== "https:") {
			return badRequest(`Unsupported proxy scheme: ${target.protocol}`);
		}

		const endpoint = targetOf(target);
		if (!endpoint) return badRequest("Invalid proxy target port");
		const { host, port } = endpoint;
		if (targetsSelf(host, port)) {
			return badRequest(
				"Refusing self-proxied request to buncargo egressGuard",
			);
		}
		if (refuses(req.method ?? "GET", host, port)) {
			res.writeHead(403, {
				"content-type": "text/plain",
				"x-buncargo-egress-blocked": "1",
			});
			res.end(blockedBody(host, port));
			return;
		}

		const headers = { ...req.headers };
		delete headers["proxy-connection"];
		const makeRequest =
			target.protocol === "https:" ? httpsRequest : httpRequest;
		const upstream = makeRequest(
			{
				hostname: host,
				port,
				method: req.method,
				path: `${target.pathname}${target.search}`,
				headers,
			},
			(upstreamRes) => {
				if (res.destroyed || res.writableEnded) {
					upstreamRes.resume();
					return;
				}
				upstreamRes.on("error", () => {
					if (!res.destroyed) res.destroy();
				});
				res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
				upstreamRes.pipe(res);
			},
		);
		const abortUpstream = () => {
			if (!res.writableEnded) upstream.destroy();
		};
		req.on("error", abortUpstream);
		res.on("close", abortUpstream);
		upstream.on("error", (error) => {
			if (res.destroyed || res.writableEnded) return;
			if (res.headersSent) {
				res.destroy(error);
				return;
			}
			res.writeHead(502, { "content-type": "text/plain" });
			res.end(`Proxy upstream error: ${error.message}\n`);
		});
		req.pipe(upstream);
	});

	server.on("connection", trackSocket);
	server.on("clientError", (_error, socket) => {
		if (!socket.destroyed) {
			socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
		}
	});

	server.on("connect", (req, clientSocket: Socket, head) => {
		const target = parseConnectAuthority(req.url ?? "");
		if (!target || targetsSelf(target.host, target.port)) {
			clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
			return;
		}
		if (refuses("CONNECT", target.host, target.port)) {
			const body = blockedBody(target.host, target.port);
			clientSocket.end(
				`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nX-Buncargo-Egress-Blocked: 1\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
			);
			return;
		}

		let established = false;
		const upstream = connect(target.port, target.host, () => {
			if (clientSocket.destroyed) {
				upstream.destroy();
				return;
			}
			upstream.setTimeout(0);
			established = true;
			clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (head.length > 0) upstream.write(head);
			upstream.pipe(clientSocket);
			clientSocket.pipe(upstream);
		});
		upstream.setTimeout(30_000, () => {
			if (!established) upstream.destroy(new Error("Upstream connect timeout"));
		});
		trackSocket(upstream);

		upstream.on("error", () => {
			if (clientSocket.destroyed) return;
			if (!established) {
				clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
			} else {
				clientSocket.destroy();
			}
		});
		upstream.once("close", () => {
			if (!clientSocket.destroyed) clientSocket.destroy();
		});
		const closeUpstream = () => upstream.destroy();
		clientSocket.on("error", closeUpstream);
		clientSocket.on("close", closeUpstream);
	});

	boundPort = await listenLoopback(server);
	// A failed accept must not crash the run; client errors arrive as `clientError`.
	server.on("error", () => {});

	return {
		port: boundPort,
		url: `http://127.0.0.1:${boundPort}`,
		learnEnv: (process, env) => {
			for (const host of guardedEnvs.learn(process, env)) learned.add(host);
		},
		settleEnvs: () => guardedEnvs.settle(),
		close: async () => {
			reporter.flush();
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
			});
		},
	};
}
