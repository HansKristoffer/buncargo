import { isRecord, isString } from "hanzio";

/**
 * What the CLI and the root daemon agree on: one protocol number, the ports,
 * and the health exchange.
 *
 * The daemon is one machine-wide process, and every project on the machine
 * talks to it from whatever buncargo version it pins. Comparing versions would
 * make two projects on different releases each see the other's install as
 * stale, and reinstalling would downgrade the daemon under the other project,
 * dropping every proxied websocket on the machine. A protocol number moves only
 * when the CLI starts to rely on something an older daemon cannot do.
 */

/**
 * The protocol this source speaks: what the daemon built from it reports in
 * its health body, and what `hosts install` records in the manifest.
 *
 * 2: health carries `protocol` and answers `?refresh` after a reload.
 * 3: per-route HTML script overlays (`app.overlay` / `/__buncargo/overlay.js`).
 */
export const HOSTS_PROTOCOL = 3;

/** Earliest daemon protocol that supports `app.overlay`. */
export const OVERLAY_HOSTS_PROTOCOL = 3;

/**
 * The oldest daemon this CLI can work with. Below it the daemon is stale and
 * `buncargo hosts install` updates it; at or above it, newer included, it is
 * left alone.
 */
export const MIN_HOSTS_PROTOCOL = 2;

/** The daemon binds these and nothing else. */
export const HOSTS_HTTPS_PORT = 443;
export const HOSTS_HTTP_PORT = 80;

/**
 * How long without a finished reload before the daemon's loop is presumed
 * stopped. Comfortably above its reload backoff ceiling, so a daemon that is
 * merely backing off through a run of failures is not mistaken for a dead one.
 */
export const RELOAD_STALL_MS = 45_000;

export const HEALTH_PATH = "/_buncargo/health";
/**
 * Asked on the health path, the daemon reloads before it answers, so the CLI
 * learns whether its new routes are served in one round trip.
 */
export const HEALTH_REFRESH_PARAM = "refresh";

const HEALTH_TIMEOUT_MS = 500;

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
	// A bare 200 is not enough. `ensureHostsDaemonRunning` skips the
	// port-squatter check once health passes, so treating any responder on :443
	// as ours would hand the whole named-host flow to whatever else listens.
	const isBuncargoProxy =
		isRecord(value) && value.ok === true && typeof value.routes === "number";
	if (!isBuncargoProxy) return undefined;

	const { protocol, hostnames, lastReloadAt, bindError } = value;
	if (
		typeof protocol !== "number" ||
		protocol < MIN_HOSTS_PROTOCOL ||
		!Array.isArray(hostnames) ||
		!hostnames.every(isString) ||
		typeof lastReloadAt !== "number"
	) {
		return { outdated: true };
	}

	return {
		protocol,
		hostnames,
		lastReloadAt,
		bindError: isString(bindError) ? bindError : undefined,
	};
}

/** `host:port` with IPv6 bracketed, for a URL. */
export function loopbackAuthority(hostname: string, port: number): string {
	return `${hostname.includes(":") ? `[${hostname}]` : hostname}:${port}`;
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
