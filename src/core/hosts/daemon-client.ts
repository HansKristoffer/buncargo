import { promiseTimeout } from "hanzio";
import { isTcpPortOpen } from "../tcp-probe";
import { RELOAD_STALL_MS } from "./daemon";
import { readDaemonPid } from "./daemon-pid";
import { HOSTS_HTTPS_PORT, MIN_HOSTS_PROTOCOL } from "./protocol";
import { loopbackAuthority, type ProxyHealth, readProxyHealth } from "./proxy";
import { describeStaleHostsService, isHostsServiceInstalled } from "./service";
import { hostsServiceLogHint } from "./service-files";
import { describePortSquatter } from "./squatter";

/**
 * Talking to the named-hosts daemon from the CLI side.
 *
 * Deliberately separate from the daemon itself: this reaches for the service
 * manifest and, to name whatever else holds `:443`, the container runtimes,
 * none of which belongs in the single file a root launchd job executes.
 */

/**
 * What the running daemon reports it is serving, if it answers at all.
 *
 * `port` is for tests, which bind a proxy of their own: the daemon only ever
 * binds {@link HOSTS_HTTPS_PORT}.
 */
export async function readHostsDaemonHealth(
	options: { port?: number; refresh?: boolean; timeoutMs?: number } = {},
): Promise<ProxyHealth | undefined> {
	const { port = HOSTS_HTTPS_PORT, ...probe } = options;
	return readProxyHealth(port, "127.0.0.1", probe);
}

export async function isHostsDaemonHealthy(port?: number): Promise<boolean> {
	return (await readHostsDaemonHealth({ port })) !== undefined;
}

/**
 * A daemon that cannot serve, whether or not it answers.
 *
 * Health alone is not enough: the listener and the reload loop are independent,
 * so a daemon whose loop stopped keeps returning 200 while every named URL
 * 404s against a frozen map. Both cases want the same repair: reload it. So
 * does an outdated daemon, which the reload replaces with this version's.
 */
export async function isHostsDaemonWedged(): Promise<boolean> {
	const health = await readHostsDaemonHealth();
	if (!health || health.outdated) return true;
	return reloadAge(health).stalled;
}

/**
 * How long ago the daemon last finished a reload, and whether that is long
 * enough to read as a loop that has stopped ({@link RELOAD_STALL_MS}).
 */
export function reloadAge(health: { lastReloadAt: number }): {
	seconds: number;
	stalled: boolean;
} {
	const ageMs = Date.now() - health.lastReloadAt;
	return {
		seconds: Math.round(ageMs / 1000),
		stalled: ageMs > RELOAD_STALL_MS,
	};
}

/**
 * Of `hostnames`, the ones the registry lists and a current daemon does not
 * serve; none when it is down or outdated. Both halves look fine on their
 * own, and only the browser sees the 404, so `hosts status` and `doctor` ask
 * this.
 */
export function unservedHostnames(
	health: ProxyHealth | undefined,
	hostnames: readonly string[],
): string[] {
	if (!health || health.outdated) return [];
	const served = new Set(health.hostnames);
	return hostnames.filter((hostname) => !served.has(hostname));
}

/**
 * A daemon that answers below this CLI's protocol. It is reported rather than
 * served on trust: nothing it serves can be proven the way this CLI proves it.
 */
export const OUTDATED_DAEMON_MESSAGE = `the named-hosts daemon is older than this buncargo supports (protocol ${MIN_HOSTS_PROTOCOL}). Run \`buncargo hosts install\` to update it.`;

/**
 * A loopback address the browser will dial that is answered by something other
 * than our proxy, or `undefined` when every family is ours or closed.
 *
 * Health over `127.0.0.1` proves nothing about `::1`, and browsers resolve
 * `*.localhost` to both and try `::1` first. A dual-stack server on the same
 * port (Node's default `listen(443)`, Portless, Caddy) binds beside a proxy
 * that only holds one family, and its plain-HTTP answer surfaces in the
 * browser as ERR_SSL_PROTOCOL_ERROR while every CLI check passes.
 */
export async function describeLoopbackHijack(
	httpsPort = HOSTS_HTTPS_PORT,
): Promise<string | undefined> {
	// Every caller has already proven `127.0.0.1` answers with our daemon via
	// `readHostsDaemonHealth`; only `::1` needs checking for a squatter.
	const hostname = "::1";
	const hijacked =
		(await isTcpPortOpen(httpsPort, hostname, 500)) &&
		(await readProxyHealth(httpsPort, hostname)) === undefined;
	if (!hijacked) return undefined;

	const daemonPid = readDaemonPid();
	const squatter = describePortSquatter(httpsPort, {
		ignorePids: daemonPid === undefined ? [] : [daemonPid],
	});
	return `something other than buncargo is answering on ${loopbackAuthority(hostname, httpsPort)}, which browsers try first for .localhost names. ${squatter ?? `Stop it (\`sudo lsof -nP -iTCP:${httpsPort} -sTCP:LISTEN\`) or set hosts: false.`}`;
}

/** How long the CLI waits for the daemon to serve a route it registered. */
const ROUTE_PICKUP_TIMEOUT_MS = 3000;
/**
 * Between probes that did not settle it. Each probe already reloads, so a
 * second one is for a probe a rebind cut off, or a mint still in progress.
 */
const ROUTE_RETRY_MS = 50;
/**
 * A refresh probe waits for a reload, which is a file read and at most a
 * rebind: longer than a bare health answer, inside the pickup budget.
 */
const REFRESH_PROBE_TIMEOUT_MS = 1000;

export type DaemonRouteCheck =
	{ ok: true; protocol?: number } | { ok: false; reason: string };

/**
 * Wait until the daemon is actually serving `hostnames`.
 *
 * Registering a route only writes a file, and a daemon whose loop has stopped
 * keeps answering health checks with a map that will never contain it.
 * Without this the CLI would advertise `https://app.project.localhost` while
 * the browser gets a 404 from our own proxy. Each probe asks the daemon to
 * reload first (`?refresh`), so a healthy daemon settles it in one round trip.
 *
 * A probe that does not answer is retried rather than reported. The daemon
 * rebinds its listener whenever the CLI remints the certificate, which is
 * exactly what the first run in a new worktree causes, and that rebind cuts
 * off the probe that asked for it: a single unanswered probe is the normal
 * shape of a healthy startup.
 */
export async function waitForDaemonRoutes(
	hostnames: string[],
	options: { timeoutMs?: number; port?: number } = {},
): Promise<DaemonRouteCheck> {
	if (hostnames.length === 0) return { ok: true };

	const deadline = Date.now() + (options.timeoutMs ?? ROUTE_PICKUP_TIMEOUT_MS);
	let missing: string[] = [...hostnames];
	let everAnswered = false;
	let bindError: string | undefined;

	// Run the `::1` hijack check in parallel with the initial `?refresh` probe.
	// If it flags a hijack (rare, or transient during a cert rebind), re-check
	// once after `?refresh` settles before reporting.
	const initialHijack = describeLoopbackHijack(options.port);

	for (;;) {
		const health = await readHostsDaemonHealth({
			port: options.port,
			refresh: true,
			timeoutMs: REFRESH_PROBE_TIMEOUT_MS,
		});
		if (health !== undefined) {
			everAnswered = true;
			if (health.outdated) {
				await initialHijack;
				return { ok: false, reason: OUTDATED_DAEMON_MESSAGE };
			}
			bindError = health.bindError;
			const served = new Set(health.hostnames);
			missing = hostnames.filter((hostname) => !served.has(hostname));
			if (missing.length === 0) {
				const firstHijack = await initialHijack;
				const hijack = firstHijack
					? await describeLoopbackHijack(options.port)
					: undefined;
				return hijack
					? { ok: false, reason: hijack }
					: { ok: true, protocol: health.protocol };
			}
		}

		const remaining = deadline - Date.now();
		if (remaining <= 0) break;
		await promiseTimeout(Math.min(ROUTE_RETRY_MS, remaining));
	}

	await initialHijack;
	return {
		ok: false,
		reason: describeRouteGap({
			missing,
			everAnswered,
			bindError,
			port: options.port ?? HOSTS_HTTPS_PORT,
		}),
	};
}

/**
 * Which failure it is matters: a daemon that never answered needs a restart,
 * one that cannot load the certificate covering these hostnames is still
 * serving the previous one, and one that answered without them has a registry
 * it is not picking up.
 */
function describeRouteGap(input: {
	missing: string[];
	everAnswered: boolean;
	bindError: string | undefined;
	port: number;
}): string {
	const names = input.missing.join(", ");

	if (!input.everAnswered) {
		return `the daemon on :${input.port} stopped answering. Run \`buncargo hosts install\`.`;
	}

	if (input.bindError !== undefined) {
		return `the daemon could not load the certificate covering ${names} (${input.bindError}). Check ${hostsServiceLogHint()}, then run \`buncargo hosts install\`.`;
	}

	return `the daemon is not serving ${names}. Run \`buncargo hosts install\`.`;
}

const HEALTH_POLL_MS = 150;
/** Budget after `hosts install` / doctor, while launchd/systemd cold-starts the unit. */
export const SERVICE_START_TIMEOUT_MS = 15_000;
/**
 * How long a routine run waits for an installed, current unit to answer.
 *
 * The daemon is briefly down after its own stall exit, while another project
 * reinstalls it, and at login. A run cannot attach later, because its apps'
 * environments are fixed at spawn, so giving up on one unanswered probe would
 * leave it on `localhost:port` for its whole life.
 */
export const DAEMON_RESTART_GRACE_MS = 2_000;

/** What {@link ensureHostsDaemonRunning} asks of the machine. */
export interface HostsDaemonProbe {
	healthy: () => Promise<boolean>;
	serviceInstalled: () => boolean;
	/** Why the installed unit is not this buncargo's, if it is not. */
	staleService: () => string | undefined;
	/** Whatever else holds the daemon's port, named. */
	squatter: () => string | undefined;
	now: () => number;
	sleep: (ms: number) => Promise<void>;
}

/** The machine behind {@link ensureHostsDaemonRunning}: the daemon on :443. */
export function hostsDaemonProbe(): HostsDaemonProbe {
	return {
		healthy: () => isHostsDaemonHealthy(),
		serviceInstalled: isHostsServiceInstalled,
		staleService: describeStaleHostsService,
		squatter: () => describePortSquatter(HOSTS_HTTPS_PORT),
		now: Date.now,
		sleep: (ms) => promiseTimeout(ms),
	};
}

async function pollHealthy(
	probe: Pick<HostsDaemonProbe, "healthy" | "now" | "sleep">,
	timeoutMs: number,
): Promise<boolean> {
	const deadline = probe.now() + timeoutMs;
	for (;;) {
		if (await probe.healthy()) return true;
		const remaining = deadline - probe.now();
		if (remaining <= 0) return false;
		await probe.sleep(Math.min(HEALTH_POLL_MS, remaining));
	}
}

/** Whether the daemon answers, and if not, what to do about it. */
export type DaemonStart = { ok: true } | { ok: false; message: string };

/**
 * Confirm the machine's `:443` proxy is up, or say what to do about it.
 *
 * Never starts one itself. The listener sets `SO_REUSEPORT` for a gapless
 * reload handover, so a second process would bind `:443`
 * *successfully* and the two would answer from separate route maps at random.
 * The service is the only thing that owns this port; every caller here reaches
 * this after `runHostsInstall` has loaded it.
 *
 * An installed, current unit that does not answer gets `timeoutMs`
 * ({@link DAEMON_RESTART_GRACE_MS} unless given) to come back: `KeepAlive`
 * restarts it within that.
 */
export async function ensureHostsDaemonRunning(
	probe: HostsDaemonProbe,
	options: { timeoutMs?: number } = {},
): Promise<DaemonStart> {
	if (await probe.healthy()) {
		return { ok: true };
	}

	if (!probe.serviceInstalled()) {
		// Naming whatever else is on the port is the whole value of this
		// message: "not running" sends someone to the wrong file.
		return {
			ok: false,
			message:
				probe.squatter() ??
				"Named-hosts service is not installed. Run `buncargo hosts install`.",
		};
	}

	const stale = probe.staleService();
	if (stale) {
		return { ok: false, message: stale };
	}

	const waitMs = options.timeoutMs ?? DAEMON_RESTART_GRACE_MS;
	if (await pollHealthy(probe, waitMs)) {
		return { ok: true };
	}

	return {
		ok: false,
		message: `Named-hosts service is installed but did not answer on :${HOSTS_HTTPS_PORT}. Check ${hostsServiceLogHint()}, then run \`buncargo hosts install\`.`,
	};
}
