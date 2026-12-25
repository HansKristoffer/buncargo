import { type Clock, MONOTONIC_CLOCK } from "../clock";
import { pollUntil, pollWith } from "../deadline";
import { isTcpPortOpen } from "../tcp-probe";
import { readDaemonPid } from "./daemon-pid";
import {
	HOSTS_HTTPS_PORT,
	loopbackAuthority,
	MIN_HOSTS_PROTOCOL,
	type ProxyHealth,
	RELOAD_STALL_MS,
	readProxyHealth,
} from "./protocol";
import { describeStaleHostsService, isHostsServiceInstalled } from "./service";
import { hostsServiceLogHint } from "./service-files";
import { describePortSquatter } from "./squatter";

/**
 * Talking to the named-hosts daemon from the CLI side. The daemon must never
 * import this: it reaches for the service manifest and the container runtimes.
 */

/** What the running daemon reports it is serving, if it answers at all. */
export function readHostsDaemonHealth(): Promise<ProxyHealth | undefined> {
	return readProxyHealth(HOSTS_HTTPS_PORT);
}

export async function isHostsDaemonHealthy(): Promise<boolean> {
	return (await readHostsDaemonHealth()) !== undefined;
}

/**
 * A daemon that cannot serve, whether or not it answers: the listener keeps
 * returning 200 after the reload loop stopped. A reload repairs both, and
 * replaces an outdated daemon with this version's.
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
 * serve; none when it is down or outdated.
 */
export function unservedHostnames(
	health: ProxyHealth | undefined,
	hostnames: readonly string[],
): string[] {
	if (!health || health.outdated) return [];
	const served = new Set(health.hostnames);
	return hostnames.filter((hostname) => !served.has(hostname));
}

/** For a daemon that answers below this CLI's protocol. */
export const OUTDATED_DAEMON_MESSAGE = `the named-hosts daemon is older than this buncargo supports (protocol ${MIN_HOSTS_PROTOCOL}). Run \`buncargo hosts install\` to update it.`;

/**
 * What answers on `::1` other than our proxy, if anything. Browsers try `::1`
 * before `127.0.0.1` for `*.localhost`, so a dual-stack server beside the proxy
 * gives them ERR_SSL_PROTOCOL_ERROR while every CLI check passes. Callers have
 * already proven `127.0.0.1` is ours.
 */
export async function describeLoopbackHijack(
	httpsPort = HOSTS_HTTPS_PORT,
): Promise<string | undefined> {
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
/** Between probes a rebind cut off, or that found a mint still in progress. */
const ROUTE_RETRY_MS = 50;
/** Longer than a bare health answer: the probe waits for a reload. */
const REFRESH_PROBE_TIMEOUT_MS = 1000;

export type DaemonRouteCheck =
	{ ok: true; protocol?: number } | { ok: false; reason: string };

/** What a daemon this CLI can work with answered. */
type CurrentHealth = Exclude<ProxyHealth, { outdated: true }>;

/**
 * Wait until the daemon is actually serving `hostnames`: registering a route
 * only writes a file. An unanswered probe is retried rather than reported,
 * because the rebind after a remint cuts off the very probe that asked for it.
 */
export async function waitForDaemonRoutes(
	hostnames: string[],
	options: {
		timeoutMs?: number;
		/** For tests, which bind a proxy of their own. */
		port?: number;
	} = {},
): Promise<DaemonRouteCheck> {
	const { port = HOSTS_HTTPS_PORT, timeoutMs = ROUTE_PICKUP_TIMEOUT_MS } =
		options;
	let lastAnswer: CurrentHealth | undefined;

	// In parallel with the first probe; one flagged during a rebind can be
	// transient, so it is checked again before it is reported.
	const initialHijack = describeLoopbackHijack(port);

	const settled = await pollUntil<DaemonRouteCheck>(
		async () => {
			const health = await readProxyHealth(port, "127.0.0.1", {
				refresh: true,
				timeoutMs: REFRESH_PROBE_TIMEOUT_MS,
			});
			if (!health) return undefined;
			if (health.outdated) {
				return { ok: false, reason: OUTDATED_DAEMON_MESSAGE };
			}

			lastAnswer = health;
			if (unservedHostnames(health, hostnames).length > 0) return undefined;

			const hijack =
				(await initialHijack) && (await describeLoopbackHijack(port));
			return hijack
				? { ok: false, reason: hijack }
				: { ok: true, protocol: health.protocol };
		},
		{ timeoutMs, intervalMs: ROUTE_RETRY_MS },
	);
	await initialHijack;

	return (
		settled ?? {
			ok: false,
			reason: describeRouteGap(hostnames, lastAnswer, port),
		}
	);
}

/**
 * Which failure it is: a daemon that never answered, one that cannot load the
 * certificate, and one not picking up the registry need different repairs.
 */
function describeRouteGap(
	hostnames: string[],
	health: CurrentHealth | undefined,
	port: number,
): string {
	if (!health) {
		return `the daemon on :${port} stopped answering. Run \`buncargo hosts install\`.`;
	}

	const names = unservedHostnames(health, hostnames).join(", ");
	if (health.bindError !== undefined) {
		return `the daemon could not load the certificate covering ${names} (${health.bindError}). Check ${hostsServiceLogHint(process.platform)}, then run \`buncargo hosts install\`.`;
	}

	return `the daemon is not serving ${names}. Run \`buncargo hosts install\`.`;
}

const HEALTH_POLL_MS = 150;
/** Budget after `hosts install` / doctor, while launchd/systemd cold-starts the unit. */
export const SERVICE_START_TIMEOUT_MS = 15_000;
/**
 * How long a routine run waits for an installed, current unit to answer: it is
 * briefly down after a stall exit, a reinstall and at login, and a run that
 * gives up stays on `localhost:port` for its whole life.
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
	clock: Clock;
}

/** The machine behind {@link ensureHostsDaemonRunning}: the daemon on :443. */
export function hostsDaemonProbe(): HostsDaemonProbe {
	return {
		healthy: isHostsDaemonHealthy,
		serviceInstalled: isHostsServiceInstalled,
		staleService: describeStaleHostsService,
		squatter: () => describePortSquatter(HOSTS_HTTPS_PORT),
		clock: MONOTONIC_CLOCK,
	};
}

/** Whether the daemon answers, and if not, what to do about it. */
export type DaemonStart = { ok: true } | { ok: false; message: string };

/**
 * Confirm the machine's `:443` proxy is up, or say what to do about it. Never
 * starts one itself: under `SO_REUSEPORT` it would bind beside the service, and
 * the two would answer from separate route maps at random.
 */
export async function ensureHostsDaemonRunning(
	probe: HostsDaemonProbe,
	options: { timeoutMs?: number } = {},
): Promise<DaemonStart> {
	if (await probe.healthy()) {
		return { ok: true };
	}

	if (!probe.serviceInstalled()) {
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

	const answers = await pollWith(probe.clock, probe.healthy, {
		timeoutMs: options.timeoutMs ?? DAEMON_RESTART_GRACE_MS,
		intervalMs: HEALTH_POLL_MS,
	});
	if (answers) return { ok: true };

	return {
		ok: false,
		message: `Named-hosts service is installed but did not answer on :${HOSTS_HTTPS_PORT}. Check ${hostsServiceLogHint(process.platform)}, then run \`buncargo hosts install\`.`,
	};
}
