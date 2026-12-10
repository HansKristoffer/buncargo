import type { Server } from "bun";
import { getErrorMessage } from "hanzio";
import {
	acceptsHtml,
	type HostsRouteOverlay,
	injectOverlayScripts,
	isHtmlContentType,
	matchingOverlayScripts,
	resolveOverlayScriptFile,
	routeOverlaysList,
	serveOverlayScript,
} from "./overlay";
import { HOSTS_PROTOCOL, MIN_HOSTS_PROTOCOL } from "./protocol";
import {
	createUpstreamResolver,
	describeUpstreamFamilies,
	type UpstreamResolver,
} from "./upstream";

export const HOPS_HEADER = "x-buncargo-hops";
export const MAX_PROXY_HOPS = 5;
export const HEALTH_PATH = "/_buncargo/health";
/**
 * Asked on the health path, the daemon reloads before it answers, so the CLI
 * learns whether its new routes are served in one round trip.
 */
const HEALTH_REFRESH_PARAM = "refresh";

/**
 * What the proxy can say about the routes it is serving.
 *
 * `lastReloadAt` is what separates "no project has registered a hostname" from
 * "the owner stopped refreshing and we are serving a frozen map", which look
 * identical from a 404.
 */
export interface ProxyRoutesView {
	/**
	 * Hostnames the bound listener answers for: routed, and its leaf covers them.
	 * Read only by health and a 404, so a view may build it on read.
	 */
	readonly hostnames: string[];
	/** Epoch ms of the last reload that finished, whether or not it loaded. */
	lastReloadAt: number;
	/**
	 * Why the listener could not move to the certificate on disk. It keeps the
	 * previous leaf meanwhile, so `hostnames` lacks whatever that leaf misses.
	 */
	bindError?: string;
}

const LOOP_MESSAGE =
	"Loop Detected: request has passed through buncargo too many times.\nAdd changeOrigin: true to your dev server proxy config.\n";

interface ProxyRouteTarget {
	port: number;
	overlay?: HostsRouteOverlay | readonly HostsRouteOverlay[];
}

export type ProxyRouteLookup = (
	hostname: string,
) => number | ProxyRouteTarget | undefined;

function textResponse(status: number, body: string): Response {
	return new Response(body, {
		status,
		headers: { "content-type": "text/plain; charset=utf-8" },
	});
}

/**
 * Connection-scoped headers that describe the hop we terminated, not the
 * request. Forwarding them upstream (RFC 9110 7.6.1) makes the dev server
 * negotiate against a connection that ends at the proxy.
 */
const HOP_BY_HOP_HEADERS = [
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
];

/**
 * The subprotocol the client offered, which the upstream handshake has to
 * repeat verbatim.
 *
 * Vite only adopts an upgrade whose `sec-websocket-protocol` is `vite-hmr`;
 * anything else leaves the socket in its HTTP server with no `error` listener,
 * and the next reset takes the dev server down with an unhandled ECONNRESET.
 */
function requestedSubprotocol(request: Request): string | undefined {
	const offered = request.headers.get("sec-websocket-protocol");
	if (!offered) return undefined;
	return offered.split(",")[0]?.trim() || undefined;
}

export function hostnameFromHostHeader(host: string | null): string {
	if (!host) return "";

	const trimmed = host.trim().toLowerCase();
	if (trimmed.startsWith("[")) {
		const end = trimmed.indexOf("]");
		return end === -1 ? trimmed : trimmed.slice(1, end);
	}

	const colon = trimmed.lastIndexOf(":");
	if (colon > 0 && /^\d+$/.test(trimmed.slice(colon + 1))) {
		return trimmed.slice(0, colon);
	}
	return trimmed;
}

export function closestHostname(
	hostname: string,
	known: string[],
): string | undefined {
	if (known.includes(hostname)) return hostname;

	// A known name that is a parent or child domain of the request. The longer
	// parent wins: `a.b.localhost` is closer to `b.localhost` than to `localhost`.
	let best: string | undefined;
	let bestScore = 0;
	for (const candidate of known) {
		if (
			hostname.endsWith(`.${candidate}`) ||
			candidate.endsWith(`.${hostname}`)
		) {
			const score = Math.min(hostname.length, candidate.length);
			if (score > bestScore) {
				best = candidate;
				bestScore = score;
			}
		}
	}
	return best;
}

export function createProxyFetch(input: {
	lookup: ProxyRouteLookup;
	routes: () => ProxyRoutesView;
	/** What a health request with {@link HEALTH_REFRESH_PARAM} waits for. */
	refresh?: () => Promise<void>;
	upstream?: UpstreamResolver;
	/** Age of `lastReloadAt` past which the map is reported as stale. */
	staleAfterMs?: number;
	/** Called from the request path when the map is stale, before answering. */
	onStale?: (ageMs: number) => void;
	now?: () => number;
}): (
	request: Request,
	server: Server<unknown>,
) => Response | Promise<Response> {
	const { lookup, routes, refresh, staleAfterMs, onStale } = input;
	const upstream = input.upstream ?? createUpstreamResolver();
	const now = input.now ?? Date.now;

	/**
	 * Notice a frozen route map from the request path, not a timer: the owner's
	 * stopped scheduling would stop a timer too.
	 */
	function reloadAgeMs(view: ProxyRoutesView): number {
		const age = now() - view.lastReloadAt;
		if (staleAfterMs !== undefined && age > staleAfterMs) {
			onStale?.(age);
		}
		return age;
	}

	return async (request, server) => {
		const url = new URL(request.url);

		if (url.pathname === HEALTH_PATH) {
			// A reload that failed still answers: the body says what is served.
			if (refresh && url.searchParams.has(HEALTH_REFRESH_PARAM)) {
				await refresh().catch(() => {});
			}

			const view = routes();
			reloadAgeMs(view);
			const { hostnames } = view;

			return Response.json({
				ok: true,
				protocol: HOSTS_PROTOCOL,
				routes: hostnames.length,
				hostnames,
				lastReloadAt: view.lastReloadAt,
				...(view.bindError === undefined ? {} : { bindError: view.bindError }),
			});
		}

		const view = routes();
		const ageMs = reloadAgeMs(view);
		const hostname = hostnameFromHostHeader(request.headers.get("host"));
		const hops =
			Number.parseInt(request.headers.get(HOPS_HEADER) ?? "0", 10) || 0;
		if (hops >= MAX_PROXY_HOPS) {
			return textResponse(508, LOOP_MESSAGE);
		}

		const resolvedRoute = lookup(hostname);
		if (resolvedRoute === undefined) {
			const hint = closestHostname(hostname, view.hostnames);
			const isStale = staleAfterMs !== undefined && ageMs > staleAfterMs;
			const stale = isStale
				? `The route map has not refreshed in ${Math.round(ageMs / 1000)}s, so this may be stale. Run \`buncargo hosts install\`.\n`
				: "";
			const message = hint
				? `No route for ${hostname}. Closest registered hostname: ${hint}\n${stale}`
				: `No route for ${hostname || "(missing Host)"}\n${stale}`;
			return textResponse(404, message);
		}

		const port =
			typeof resolvedRoute === "number" ? resolvedRoute : resolvedRoute.port;
		const overlays =
			typeof resolvedRoute === "number"
				? undefined
				: routeOverlaysList(resolvedRoute.overlay);

		if (overlays && (request.method === "GET" || request.method === "HEAD")) {
			const scriptFile = resolveOverlayScriptFile(url.pathname, overlays);
			if (scriptFile !== undefined) {
				return serveOverlayScript(scriptFile, request.method);
			}
		}

		if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
			const protocol = requestedSubprotocol(request);
			const ok = server.upgrade(request, {
				data: {
					targetPort: port,
					path: `${url.pathname}${url.search}`,
					protocol,
					pending: [],
				},
				...(protocol
					? { headers: { "sec-websocket-protocol": protocol } }
					: {}),
			});
			// After a successful upgrade Bun expects no response at all.
			if (ok) {
				return undefined as unknown as Response;
			}

			// Falling through would forward the upgrade over `fetch`, which
			// cannot complete a handshake and leaves the upstream mid-switch.
			return textResponse(400, "Malformed WebSocket upgrade request\n");
		}

		const overlayScripts =
			overlays &&
			request.method === "GET" &&
			acceptsHtml(request.headers.get("accept"))
				? matchingOverlayScripts(url.pathname, overlays)
				: [];

		const headers = new Headers(request.headers);
		for (const header of HOP_BY_HOP_HEADERS) headers.delete(header);
		if (overlayScripts.length > 0) {
			// Ask upstream for a fresh, uncompressed HTML body only on matching
			// overlay routes so injection rewrites the HTML cleanly and never
			// returns a cached 304 pre-overlay page without touching other routes.
			headers.delete("accept-encoding");
			headers.delete("if-none-match");
			headers.delete("if-modified-since");
		}
		headers.set(HOPS_HEADER, String(hops + 1));
		headers.set("x-forwarded-proto", "https");
		headers.set("x-forwarded-host", hostname);

		const forwardedFor = request.headers.get("x-forwarded-for");
		headers.set(
			"x-forwarded-for",
			forwardedFor ? `${forwardedFor}, 127.0.0.1` : "127.0.0.1",
		);
		headers.delete("host");

		const family = await upstream.resolve(port);
		if (!family) {
			return textResponse(
				502,
				`Upstream ${hostname} (${port}) is not reachable on ${describeUpstreamFamilies()}\n`,
			);
		}

		const target = `http://${family.authority}:${port}${url.pathname}${url.search}`;

		try {
			// Bun's fetch decodes gzip/br/deflate and leaves Content-Encoding
			// on the Response (oven-sh/bun#5668). Returning that from Bun.serve
			// sends plaintext labeled gzip, which browsers reject as
			// ERR_CONTENT_DECODING_FAILED. Leave the compressed bytes and header
			// paired.
			const upstreamResponse = await fetch(target, {
				method: request.method,
				headers,
				body:
					request.method === "GET" || request.method === "HEAD"
						? undefined
						: request.body,
				redirect: "manual",
				decompress: false,
				duplex: "half",
			} as BunFetchRequestInit);

			const canInjectOverlay =
				overlayScripts.length > 0 &&
				upstreamResponse.status !== 204 &&
				upstreamResponse.status !== 304 &&
				(upstreamResponse.status < 300 || upstreamResponse.status >= 400) &&
				!upstreamResponse.headers.get("content-encoding") &&
				isHtmlContentType(upstreamResponse.headers.get("content-type"));

			if (!canInjectOverlay) return upstreamResponse;

			const html = await upstreamResponse.text();
			const injected = injectOverlayScripts(html, overlayScripts);
			const body = Buffer.from(injected, "utf8");
			const responseHeaders = new Headers(upstreamResponse.headers);
			responseHeaders.delete("transfer-encoding");
			responseHeaders.delete("etag");
			responseHeaders.set("content-length", String(body.byteLength));
			return new Response(body, {
				status: upstreamResponse.status,
				statusText: upstreamResponse.statusText,
				headers: responseHeaders,
			});
		} catch (error) {
			// Re-probe next time: the family we remembered just stopped serving.
			upstream.forget(port);
			const message = getErrorMessage(error);
			return textResponse(
				502,
				`Upstream ${hostname} (${port}) is not reachable: ${message}\n`,
			);
		}
	};
}

interface ProxyWsData {
	targetPort: number;
	path: string;
	protocol?: string;
	socket?: WebSocket;
	/** Frames the client sent before the upstream handshake completed. */
	pending: (string | Buffer<ArrayBuffer>)[];
	/** Set by `close` so an in-flight upstream dial does not outlive the client. */
	closed?: boolean;
}

interface ProxyWs {
	data: ProxyWsData;
	send: (data: string | Buffer) => void;
	close: (code?: number, reason?: string) => void;
}

interface ProxyWebsocketHandlers {
	open: (ws: ProxyWs) => void;
	message: (ws: ProxyWs, message: string | Buffer<ArrayBuffer>) => void;
	close: (ws: ProxyWs) => void;
	/** Hand every bridged upstream a close frame before the proxy goes away. */
	closeAll: () => void;
}

const GOING_AWAY = 1001;
/**
 * Frames to hold while the upstream handshake completes.
 *
 * A handshake that never finishes would otherwise let a chatty client grow this
 * without bound inside a daemon that runs for days.
 */
const MAX_PENDING_FRAMES = 32;

export function createWebsocketHandlers(
	upstream: UpstreamResolver = createUpstreamResolver(),
): ProxyWebsocketHandlers {
	const upstreams = new Set<WebSocket>();

	function bridge(ws: ProxyWs, authority: string): void {
		const socket = new WebSocket(
			`ws://${authority}:${ws.data.targetPort}${ws.data.path}`,
			ws.data.protocol ? [ws.data.protocol] : undefined,
		);
		ws.data.socket = socket;
		upstreams.add(socket);

		let opened = false;
		socket.addEventListener("open", () => {
			opened = true;
			// The client is upgraded before this handshake finishes, so
			// anything it sent in between is only queued, never dropped.
			for (const frame of ws.data.pending) socket.send(frame);
			ws.data.pending.length = 0;
		});

		socket.addEventListener("message", (event) => {
			ws.send(
				typeof event.data === "string"
					? event.data
					: Buffer.from(event.data as ArrayBuffer),
			);
		});

		socket.addEventListener("close", () => {
			upstreams.delete(socket);
			ws.close();
		});

		socket.addEventListener("error", () => {
			upstreams.delete(socket);
			// Re-probe next time, as the HTTP path does: an app that restarted
			// on the other loopback family otherwise has its HMR socket dialed
			// at the old one for as long as the daemon runs.
			if (!opened) upstream.forget(ws.data.targetPort);
			ws.close();
		});
	}

	return {
		open(ws) {
			void upstream.resolve(ws.data.targetPort).then((family) => {
				// The client can go away while the probe is still running.
				if (ws.data.closed) return;
				if (!family) {
					ws.close();
					return;
				}
				bridge(ws, family.authority);
			});
		},
		message(ws, message) {
			const socket = ws.data.socket;
			if (!socket || socket.readyState !== WebSocket.OPEN) {
				if (ws.data.pending.length >= MAX_PENDING_FRAMES) {
					// The upstream is not coming up; drop the client rather than
					// buffer for it indefinitely.
					ws.data.pending.length = 0;
					ws.close();
					return;
				}
				ws.data.pending.push(message);
				return;
			}
			socket.send(message);
		},
		close(ws) {
			ws.data.closed = true;
			ws.data.pending.length = 0;

			const socket = ws.data.socket;
			if (!socket) return;
			upstreams.delete(socket);
			socket.close();
		},
		closeAll() {
			for (const socket of upstreams) {
				try {
					socket.close(GOING_AWAY, "buncargo proxy restarting");
				} catch {
					// already closing
				}
			}
			upstreams.clear();
		},
	};
}

export interface LocalProxy {
	stop: () => void;
	httpsPort: number;
	httpPort?: number;
	/**
	 * Why the http redirect listener is not bound, when one was asked for.
	 * https serves without it: a redirect is a convenience, and failing the
	 * bind over it would put every run on the machine on `localhost:port`.
	 */
	redirectError?: string;
}

/**
 * Both loopback families, IPv4 first.
 *
 * Browsers resolve `*.localhost` to `::1` as well as `127.0.0.1` and dial
 * `::1` first. A proxy bound to `127.0.0.1` alone passes every CLI health
 * check while leaving `[::1]:443` to whatever else is listening — a Node
 * server on the dual-stack wildcard binds there without conflict — and the
 * browser reports its plain-HTTP answer as ERR_SSL_PROTOCOL_ERROR.
 */
export const LOOPBACK_HOSTNAMES: readonly string[] = ["127.0.0.1", "::1"];

/** `host:port` with IPv6 bracketed, for a URL. */
export function loopbackAuthority(hostname: string, port: number): string {
	return `${hostname.includes(":") ? `[${hostname}]` : hostname}:${port}`;
}

type BunServer = ReturnType<typeof Bun.serve>;

/**
 * Bind every hostname on one port. The first bind must succeed and picks the
 * port when `0` was asked for; the rest are best-effort, so a machine without
 * IPv6 loopback still gets its IPv4 listener.
 */
function serveOnEach(
	hostnames: readonly string[],
	options: Omit<Parameters<typeof Bun.serve>[0], "hostname">,
): BunServer[] {
	const first = Bun.serve({ ...options, hostname: hostnames[0] } as never);
	const servers = [first];

	for (const hostname of hostnames.slice(1)) {
		try {
			servers.push(
				Bun.serve({ ...options, port: first.port, hostname } as never),
			);
		} catch {
			// no such family on this machine, or something else holds it
		}
	}

	return servers;
}

export async function startLocalProxy(options: {
	lookup: ProxyRouteLookup;
	routes: () => ProxyRoutesView;
	refresh?: () => Promise<void>;
	/**
	 * The pair to serve with. An empty one is refused: it would bind plain
	 * HTTP on :443 while every client speaks HTTPS to it.
	 */
	tls: { cert: string; key: string };
	httpsPort: number;
	/** Where to redirect plain http from; none binds no redirect listener. */
	httpPort?: number;
	hostname?: string;
	staleAfterMs?: number;
	onStale?: (ageMs: number) => void;
}): Promise<LocalProxy> {
	const hostnames = options.hostname ? [options.hostname] : LOOPBACK_HOSTNAMES;
	const { tls } = options;
	if (tls.cert.trim() === "" || tls.key.trim() === "") {
		throw new Error(
			"Named-hosts certificate or key is empty. Run `buncargo hosts install`.",
		);
	}

	// One resolver for both paths so an HMR upgrade reuses the family the first
	// HTTP request already probed.
	const upstream = createUpstreamResolver();
	const fetchHandler = createProxyFetch({
		lookup: options.lookup,
		routes: options.routes,
		refresh: options.refresh,
		upstream,
		staleAfterMs: options.staleAfterMs,
		onStale: options.onStale,
	});
	const websocket = createWebsocketHandlers(upstream);

	const httpsServers = serveOnEach(hostnames, {
		port: options.httpsPort,
		// A proxied stream is idle from Bun's point of view whenever the
		// upstream has nothing to send. Bun's 10s default would reset SSE,
		// oRPC Event Iterators and quiet HMR sockets mid-body, which the
		// browser reports as ERR_INCOMPLETE_CHUNKED_ENCODING on a 200.
		idleTimeout: 0,
		// So a reload can bind the replacement before stopping this one. Without
		// it the daemon has to drop the listener first, and every certificate
		// remint opens a window where :443 refuses connections.
		reusePort: true,
		fetch: fetchHandler,
		websocket: websocket as never,
		tls: { cert: tls.cert, key: tls.key },
		// Negotiated via ALPN; HTTP/1.1 clients are still served, and a browser
		// opens its WebSocket over a separate HTTP/1.1 connection since Bun does
		// not do RFC 8441 upgrades over h2.
		http2: true,
	});

	const httpsPort = httpsServers[0]?.port;
	const stopHttps = () => {
		websocket.closeAll();
		for (const server of httpsServers) server.stop(true);
	};
	if (httpsPort === undefined) {
		stopHttps();
		throw new Error("Failed to bind the local hosts proxy");
	}

	let httpServers: BunServer[] = [];
	let redirectError: string | undefined;

	if (options.httpPort !== undefined) {
		try {
			httpServers = serveOnEach(hostnames, {
				port: options.httpPort,
				// Redirect-only listener: never carries long-lived SSE or WebSockets.
				idleTimeout: 10,
				// As on https: a reload binds the replacement before stopping this.
				reusePort: true,
				fetch: redirectToHttps,
			});
		} catch (error) {
			redirectError = `could not bind :${options.httpPort} (${getErrorMessage(error)})`;
		}
	}

	return {
		httpsPort,
		httpPort: httpServers[0]?.port,
		...(redirectError === undefined ? {} : { redirectError }),
		stop() {
			// Close the bridged upstreams first: a forced server stop resets
			// them, and a reset is what kills dev servers that do not guard
			// their upgraded sockets.
			stopHttps();
			for (const server of httpServers) server.stop(true);
		},
	};
}

function redirectToHttps(request: Request): Response {
	const url = new URL(request.url);
	const host = hostnameFromHostHeader(request.headers.get("host"));
	return new Response(null, {
		status: 301,
		headers: {
			location: `https://${host}${url.pathname}${url.search}`,
		},
	});
}

const HEALTH_TIMEOUT_MS = 500;

/**
 * Whether a health body came from a buncargo proxy.
 *
 * A bare 200 is not enough. `ensureHostsDaemonRunning` skips the port-squatter
 * check once health passes, so treating any responder on :443 as ours would
 * hand the whole named-host flow to whatever else is listening.
 */
function isProxyHealthBody(value: unknown): boolean {
	if (typeof value !== "object" || value === null) return false;
	const body = value as { ok?: unknown; routes?: unknown };
	return body.ok === true && typeof body.routes === "number";
}

/**
 * What a buncargo proxy says it is serving.
 *
 * `outdated` is a buncargo daemon below {@link MIN_HOSTS_PROTOCOL}: one from
 * before the protocol existed reports none. What it serves cannot be checked
 * the way this CLI checks it, so it is not served on trust: callers tell the
 * user to update it. A daemon above this CLI's protocol is not outdated.
 */
export type ProxyHealth =
	| {
			outdated?: false;
			protocol: number;
			hostnames: string[];
			lastReloadAt: number;
			bindError?: string;
	  }
	| { outdated: true };

function parseProxyHealth(value: unknown): ProxyHealth | undefined {
	if (!isProxyHealthBody(value)) return undefined;

	const body = value as {
		protocol?: unknown;
		hostnames?: unknown;
		lastReloadAt?: unknown;
		bindError?: unknown;
	};
	if (
		typeof body.protocol !== "number" ||
		body.protocol < MIN_HOSTS_PROTOCOL ||
		!Array.isArray(body.hostnames) ||
		!body.hostnames.every(
			(entry): entry is string => typeof entry === "string",
		) ||
		typeof body.lastReloadAt !== "number"
	) {
		return { outdated: true };
	}

	return {
		protocol: body.protocol,
		hostnames: body.hostnames,
		lastReloadAt: body.lastReloadAt,
		...(typeof body.bindError === "string"
			? { bindError: body.bindError }
			: {}),
	};
}

/**
 * What the proxy says it is serving, or `undefined` when nothing answered or
 * what answered is not a buncargo proxy.
 *
 * `refresh` has the daemon reload first ({@link HEALTH_REFRESH_PARAM}); a
 * daemon too old to know it answers anyway and reads as outdated.
 */
export async function readProxyHealth(
	port: number,
	hostname = "127.0.0.1",
	options: { refresh?: boolean; timeoutMs?: number } = {},
): Promise<ProxyHealth | undefined> {
	const query = options.refresh ? `?${HEALTH_REFRESH_PARAM}` : "";
	const url = `https://${loopbackAuthority(hostname, port)}${HEALTH_PATH}${query}`;

	try {
		const response = await fetch(url, {
			signal: AbortSignal.timeout(options.timeoutMs ?? HEALTH_TIMEOUT_MS),
			tls: { rejectUnauthorized: false },
		});
		if (!response.ok) return undefined;
		return parseProxyHealth(await response.json());
	} catch {
		return undefined;
	}
}
