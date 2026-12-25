import { statSync, writeFileSync, writeSync } from "node:fs";
import { getErrorMessage } from "hanzio";
// Not `../process`, whose index pulls the container backends into the daemon.
import { isProcessAlive } from "../process/lifecycle";
import { isMissingFile } from "../registry-file";
import { shouldSyncHostsFile } from "../runtime-flags";
import { plural } from "../style";
import {
	certificateFingerprint,
	certificateServes,
	describeCertificateGap,
	readCertificatePair,
} from "./certificate-inspect";
import { releaseDaemonPid, writeDaemonPid } from "./daemon-pid";
import { createThrottledFailureLog } from "./failure-log";
import { syncHostsFile } from "./hosts-file";
import { getCertPath, getRoutesPath, HOSTS_SERVICE_LOG } from "./paths";
import { isDnsHostname } from "./plan";
import {
	HOSTS_HTTP_PORT,
	HOSTS_HTTPS_PORT,
	RELOAD_STALL_MS,
	readProxyHealth,
} from "./protocol";
import {
	LOOPBACK_HOSTNAMES,
	type LocalProxy,
	type ProxyOwner,
	type ProxyRouteLookup,
	type ProxyRoutesView,
	type ProxyRouteTarget,
	startLocalProxy,
} from "./proxy";
import {
	createProxyActivityRecorder,
	writeProxyActivity,
} from "./proxy-activity";
import { type HostsRoute, pruneHostRoutes } from "./registry";

const IDLE_EXIT_MS = 30_000;
const RELOAD_INTERVAL_MS = 1000;
/**
 * How often `/etc/hosts` is re-verified while the registered hostnames have
 * not changed, in case an external tool edited it.
 */
export const HOSTS_RECHECK_MS = 60_000;
/**
 * How often static service routes have their checkout directories re-checked
 * on idle poll ticks when `routes.json` has not changed on disk.
 */
export const SERVICE_CHECKOUT_RECHECK_MS = 10_000;
/**
 * How often the certificate is checked again while nothing changes: expiry,
 * unlike coverage, arrives with no route change or remint to announce it.
 */
export const CERTIFICATE_RECHECK_MS = 60 * 60_000;
/** Minimum gap between two reload-failure lines in the service log. */
const FAILURE_LOG_INTERVAL_MS = 60_000;

/**
 * Write straight to fd 2: the service's stderr is a file, and a `console.error`
 * Bun buffers would never reach the log of a process that does not exit.
 */
export function logDaemonError(message: string): void {
	try {
		writeSync(2, `${message}\n`);
	} catch {
		console.error(message);
	}
}

/**
 * How long without a finished reload before the daemon exits for the supervisor
 * to restart it. Twice {@link RELOAD_STALL_MS}, so in-band reloads get a full
 * stall window first: an exit drops every proxied websocket on the machine.
 */
export const STALLED_EXIT_MS = 2 * RELOAD_STALL_MS;

/**
 * What the request path does about a route map that has stopped refreshing. Not
 * a timer: the failure is a loop whose scheduling stopped, and a watchdog on
 * the same timers would stop with it.
 */
export function createStallHandler(input: {
	reload: () => void;
	log: (message: string) => void;
	exit: (code: number) => void;
}): (ageMs: number) => void {
	return (ageMs) => {
		const seconds = Math.round(ageMs / 1000);

		if (ageMs > STALLED_EXIT_MS) {
			input.log(
				`[buncargo hosts] route map has not refreshed in ${seconds}s despite in-band reloads; exiting so the service restarts`,
			);
			input.exit(1);
			return;
		}

		input.log(
			`[buncargo hosts] route map has not refreshed in ${seconds}s; reloading`,
		);
		input.reload();
	};
}

/** Above this, the log is more noise than history. */
const MAX_SERVICE_LOG_BYTES = 5_000_000;

/** Bound the append-only service log, which a crash loop fills with one repeated line. */
export function truncateOversizedLog(path: string, maxBytes: number): void {
	try {
		if (statSync(path).size <= maxBytes) return;
		// Truncate rather than unlink: launchd and systemd hold this file open,
		// and replacing it would leave them writing to an unlinked inode.
		const now = new Date().toISOString();
		writeFileSync(path, `[buncargo hosts] earlier log truncated at ${now}\n`);
	} catch {
		// Not our log to manage (no such file, not permitted): leave it.
	}
}

/** Every way the daemon ends on purpose: leave no state naming this process. */
function exitDaemon(code: number): never {
	try {
		releaseDaemonPid(process.pid);
	} catch {
		// best-effort: readers check the pid is alive before trusting it
	}
	process.exit(code);
}

export type HostsReloadReason = "startup" | "poll" | "refresh" | "recovery";

/** What the reloader serves of a registered route. */
interface ReloadedRoute extends ProxyRouteTarget {
	hostname: string;
	root: string;
}

export interface HostsReloaderDeps {
	/**
	 * Read and prune the route table. Returning the same array reference as the
	 * previous call signals the route list is unchanged (callers must return a
	 * new array whenever routes change, never mutate a previously returned array).
	 */
	pruneRoutes: (reason: HostsReloadReason) => Promise<readonly ReloadedRoute[]>;
	/**
	 * A request was proxied to a route of this checkout: what a detached
	 * run's idle limit counts (`proxy-activity.ts`).
	 */
	onRequest: (root: string) => void;
	certificateFingerprint: () => string;
	describeCertificateGap: (hostnames: string[]) => string | undefined;
	/** `undefined` while a mint holds the pair: try again on a later pass. */
	readCertificatePair: () => Promise<{ cert: string; key: string } | undefined>;
	/**
	 * Which hostnames a bound certificate answers for
	 * ({@link certificateServes}); `undefined` when it cannot be read.
	 */
	certificateServes: (
		cert: string,
	) => ((hostname: string, now: number) => boolean) | undefined;
	startProxy: (
		input: Pick<ProxyOwner, "lookup" | "routes"> & {
			tls: { cert: string; key: string };
		},
	) => Promise<LocalProxy>;
	/** Undefined when `/etc/hosts` syncing is turned off. */
	syncHostsFile?: (hostnames: string[]) => void;
	log: (message: string) => void;
	now: () => number;
	/** Only reached by a user-level daemon that has gone idle. */
	onIdleExit: () => void;
	service: boolean;
}

export interface HostsReloader {
	/** Reload, or join the reload already running. */
	reload: (reason: HostsReloadReason) => Promise<void>;
	/**
	 * A reload that starts after this call: one already running may have read
	 * the registry before the caller's write landed. Callers arriving together
	 * share it.
	 */
	refresh: () => Promise<void>;
	stop: () => void;
	/**
	 * What the proxy reports: the hostnames the bound listener answers for, the
	 * last refresh time, and why a rebind is failing.
	 */
	routes: () => ProxyRoutesView;
}

/**
 * The daemon's one job, with every edge injected so the rebind rule can be
 * tested without a port, a certificate or real time.
 */
export function createHostsReloader(deps: HostsReloaderDeps): HostsReloader {
	const routeMap = new Map<string, ReloadedRoute>();
	let proxy: LocalProxy | undefined;
	let inFlight: Promise<void> | undefined;
	let queuedRefresh: Promise<void> | undefined;
	let stopped = false;
	let lastHostKey = "";
	let lastSyncedHostKey: string | undefined;
	let lastHostsSyncAt = Number.NEGATIVE_INFINITY;
	let lastCertKey = "";
	let idleSince: number | undefined;
	let lastHostsFileFailure: string | undefined;
	let lastCertificateGap: string | undefined;
	let lastInvalidHostnames = "";
	let lastLoadedRoutes: readonly ReloadedRoute[] | undefined;
	/** The route map's keys, sorted. */
	let hostnames: string[] = [];
	let lastRedirectError: string | undefined;
	let lastGapCheckAt = Number.NEGATIVE_INFINITY;
	// What the listener serves: only a bind that succeeded advances it, since a
	// route the bound leaf does not cover is not served.
	let serves: (hostname: string, now: number) => boolean = () => false;
	let bindError: string | undefined;
	// Seeded rather than left undefined: a daemon that has not finished its
	// first reload is starting up, not frozen.
	let lastReloadAt = deps.now();

	// Every proxied request and WebSocket upgrade looks its route up here,
	// and the health path does not, so this is where a request is counted.
	const lookup: ProxyRouteLookup = (hostname) => {
		const route = routeMap.get(hostname);
		if (route) deps.onRequest(route.root);
		return route;
	};

	const routes = (): ProxyRoutesView => {
		const now = deps.now();
		return {
			get hostnames() {
				return [...routeMap.keys()].filter((hostname) => serves(hostname, now));
			},
			lastReloadAt,
			bindError,
		};
	};

	/**
	 * An unwritable `/etc/hosts` stops named hostnames resolving, so it cannot
	 * stay silent. It also must not fail the reload or spam once a second, so
	 * it is reported once per distinct cause.
	 */
	function reportHostsFileFailure(action: string, error: unknown): void {
		const message = getErrorMessage(error);
		if (message === lastHostsFileFailure) return;

		lastHostsFileFailure = message;
		deps.log(`[buncargo hosts] could not ${action} /etc/hosts: ${message}`);
	}

	/**
	 * Announce a certificate that no longer covers everything registered, and
	 * announce it again once it does. Only on a change: the gap survives until
	 * a CLI run remints, which can be hours.
	 */
	function reportCertificateGap(gap: string | undefined): void {
		if (gap === lastCertificateGap) return;
		lastCertificateGap = gap;
		deps.log(
			gap
				? `[buncargo hosts] ${gap}`
				: "[buncargo hosts] certificate now covers every registered hostname",
		);
	}

	/**
	 * A hostname that is not a DNS name never reaches the map or `/etc/hosts`:
	 * `routes.json` is user-writable and this process is root, so a newline in
	 * one would be lines of the user's choosing in the hosts file. Logged once
	 * per distinct set, since the file is read every second.
	 */
	function servableRoutes(loaded: readonly ReloadedRoute[]): ReloadedRoute[] {
		const invalid = loaded
			.filter((route) => !isDnsHostname(route.hostname))
			.map((route) => JSON.stringify(route.hostname))
			.join(", ");

		if (invalid !== "" && invalid !== lastInvalidHostnames) {
			deps.log(
				`[buncargo hosts] ignoring routes whose hostname is not a DNS name: ${invalid}. Remove them from ${getRoutesPath()}.`,
			);
		}

		lastInvalidHostnames = invalid;
		return loaded.filter((route) => isDnsHostname(route.hostname));
	}

	async function performReload(reason: HostsReloadReason): Promise<void> {
		if (stopped) return;
		// Load before clearing, so a registry that could not be read leaves the
		// previous map serving. An unreadable file is not a file with no routes,
		// and clearing first would 404 every named URL on the machine.
		const loaded = await deps.pruneRoutes(reason);
		if (stopped) return;

		if (loaded !== lastLoadedRoutes) {
			lastLoadedRoutes = loaded;
			routeMap.clear();
			for (const route of servableRoutes(loaded)) {
				routeMap.set(route.hostname, route);
			}
			hostnames = [...routeMap.keys()].sort();
		}
		const hostKey = hostnames.join(",");

		if (hostnames.length === 0) {
			idleSince ??= deps.now();
			if (!deps.service && deps.now() - idleSince > IDLE_EXIT_MS) {
				proxy?.stop();
				try {
					deps.syncHostsFile?.([]);
				} catch (error) {
					reportHostsFileFailure("clean", error);
				}
				deps.onIdleExit();
				return;
			}
		} else {
			idleSince = undefined;
		}

		// Not on every tick: the poll runs once a second, and the recheck
		// window still catches an external edit.
		const hostsSyncDue =
			hostKey !== lastSyncedHostKey ||
			lastHostsFileFailure !== undefined ||
			reason === "refresh" ||
			deps.now() - lastHostsSyncAt >= HOSTS_RECHECK_MS;
		if (hostsSyncDue && deps.syncHostsFile) {
			try {
				deps.syncHostsFile(hostnames);
				lastSyncedHostKey = hostKey;
				lastHostsSyncAt = deps.now();
				lastHostsFileFailure = undefined;
			} catch (error) {
				reportHostsFileFailure("update", error);
			}
		}

		// Only the TLS material is baked into the listener; `lookup` reads the
		// live route map. Rebinding on a route change too would drop every
		// proxied websocket each time an app registers or expires, and a dev
		// server whose HMR socket is reset mid-session usually dies with it.
		const certKey = deps.certificateFingerprint();
		const mustBind = !proxy || certKey !== lastCertKey;
		const recheckDue = deps.now() - lastGapCheckAt >= CERTIFICATE_RECHECK_MS;
		if (!mustBind && hostKey === lastHostKey && !recheckDue) {
			return;
		}

		// Minting belongs to the CLI. A hostname the leaf does not cover fails
		// TLS for that hostname alone, so report it and serve the rest.
		reportCertificateGap(deps.describeCertificateGap(hostnames));
		lastGapCheckAt = deps.now();

		lastHostKey = hostKey;
		if (!mustBind) return;

		try {
			await rebind(certKey);
		} catch (error) {
			// Health says so: the routes it lists are only those the previous
			// leaf covers, and the CLI names this as the reason the rest are not.
			bindError = getErrorMessage(error);
			throw error;
		}
	}

	async function rebind(certKey: string): Promise<void> {
		// Read before stopping: an unreadable pair should leave the running
		// listener alone rather than take every named URL down first.
		const pair = await deps.readCertificatePair();
		// A mint in progress. `lastCertKey` stays put, so the next pass, or the
		// rename that lands the mint, rebinds.
		if (!pair || stopped) return;

		// Bind the replacement *before* dropping the old listener: both hold the
		// port under SO_REUSEPORT, so :443 always answers. A throw leaves the
		// previous listener serving and `lastCertKey` unadvanced, for a retry.
		const next = await deps.startProxy({ lookup, routes, tls: pair });

		if (stopped) {
			next.stop();
			return;
		}

		const previous = proxy;
		proxy = next;
		previous?.stop();
		lastCertKey = certKey;
		reportRedirectError(next.redirectError);

		const leafServes = deps.certificateServes(pair.cert);
		// The listener took it, so it serves something: list the route map
		// rather than nothing, which would put every run on `localhost:port`.
		// Logged once per bind, which is once per certificate.
		if (leafServes === undefined) {
			const message = `[buncargo hosts] could not read the names or expiry of the certificate the listener bound (${getCertPath()}); health lists every route. If named URLs fail TLS, run \`buncargo hosts install\`.`;
			deps.log(message);
		}

		serves = leafServes ?? (() => true);
		// Only a bind that succeeded clears it: a pass that found a mint in
		// progress bound nothing, and the failure it would hide still stands.
		bindError = undefined;
	}

	/**
	 * `:80` only redirects to https, so the listener serves without it. Said
	 * once per cause: every remint binds again and meets the same holder.
	 */
	function reportRedirectError(error: string | undefined): void {
		if (error === lastRedirectError) return;

		lastRedirectError = error;
		if (error === undefined) return;

		deps.log(
			`[buncargo hosts] serving https without the http:// redirect: ${error}`,
		);
	}

	function reload(reason: HostsReloadReason): Promise<void> {
		// Every reload that finishes advances `lastReloadAt`, failed or not: on
		// success alone, an unreadable registry would look like a stalled loop,
		// and stall recovery would exit a daemon that a restart cannot help.
		inFlight ??= performReload(reason).finally(() => {
			lastReloadAt = deps.now();
			inFlight = undefined;
		});
		return inFlight;
	}

	function refresh(): Promise<void> {
		const running = inFlight;
		if (!running) return reload("refresh");

		queuedRefresh ??= running
			.catch(() => {})
			.then(() => {
				queuedRefresh = undefined;
				return reload("refresh");
			});
		return queuedRefresh;
	}

	return {
		reload,
		refresh,
		stop: () => {
			stopped = true;
			proxy?.stop();
			proxy = undefined;
		},
		routes,
	};
}

/** `"missing"` when absent; `undefined` when it cannot be stat'd. */
function routesFileStamp(path: string): string | undefined {
	try {
		const stat = statSync(path);
		return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
	} catch (error) {
		return isMissingFile(error) ? "missing" : undefined;
	}
}

/**
 * Skips the registry lock and JSON parse on idle 1-second `"poll"` ticks when
 * `routes.json` has not changed on disk, every cached app pid is still alive,
 * and static service routes were checked recently. Any other reason always
 * runs a full locked prune.
 */
export function createCachedRoutePruner(deps: {
	stamp: () => string | undefined;
	prune: () => Promise<HostsRoute[]>;
	isAlive: (pid: number) => boolean;
	now: () => number;
}): (reason: HostsReloadReason) => Promise<readonly HostsRoute[]> {
	/** What the file looked like when `cached` was read from it. */
	let cachedStamp: string | undefined;
	let cached: readonly HostsRoute[] = [];
	let lastServiceCheckAt = Number.NEGATIVE_INFINITY;

	return async (reason) => {
		const stamp = deps.stamp();
		if (reason === "poll" && stamp !== undefined && stamp === cachedStamp) {
			const serviceCheckDue =
				cached.some((route) => route.kind === "service") &&
				deps.now() - lastServiceCheckAt >= SERVICE_CHECKOUT_RECHECK_MS;
			const allAppsAlive = cached.every(
				(route) => route.kind !== "app" || deps.isAlive(route.pid),
			);
			if (!serviceCheckDue && allAppsAlive) return cached;
		}

		cached = Object.freeze(await deps.prune());
		// Only when the file stayed untouched across `prune()`: a CLI write that
		// landed after it released the file lock is one the next poll must read.
		cachedStamp = deps.stamp() === stamp ? stamp : undefined;
		lastServiceCheckAt = deps.now();
		return cached;
	};
}

export async function runHostsDaemon(options: {
	service?: boolean;
}): Promise<void> {
	const service = options.service ?? false;

	// Under SO_REUSEPORT a second daemon binds beside the first, and the two
	// answer from separate route maps at random. Foreground only: under
	// `KeepAlive` an exit here would be respawned at once.
	if (!service && (await readProxyHealth(HOSTS_HTTPS_PORT)) !== undefined) {
		logDaemonError(
			`[buncargo hosts] a daemon is already serving :${HOSTS_HTTPS_PORT}; nothing to do`,
		);
		return;
	}

	if (service) truncateOversizedLog(HOSTS_SERVICE_LOG, MAX_SERVICE_LOG_BYTES);

	writeDaemonPid(process.pid);

	const activity = createProxyActivityRecorder({
		write: writeProxyActivity,
		now: Date.now,
	});
	let consecutiveFailures = 0;
	const failureLog = createThrottledFailureLog({
		log: logDaemonError,
		now: Date.now,
		intervalMs: FAILURE_LOG_INTERVAL_MS,
	});

	// A throw (:443 taken, unreadable registry) must never end the process:
	// `KeepAlive` would respawn it forever. The next tick retries.
	async function reloadOrReport(run: () => Promise<void>): Promise<void> {
		try {
			await run();
			if (consecutiveFailures > 0) {
				logDaemonError(
					`[buncargo hosts] reload recovered after ${plural(consecutiveFailures, "failed attempt")}`,
				);
			}
			consecutiveFailures = 0;
			failureLog.reset();
		} catch (error) {
			consecutiveFailures += 1;
			const message = getErrorMessage(error);
			failureLog.report(`[buncargo hosts] reload failed: ${message}`);
		}
	}

	// A loop that stops advancing is invisible: `Bun.serve` keeps answering
	// while every named URL 404s. Serving a request is the one signal still
	// known to work, so it drives the repair.
	const onStale = createStallHandler({
		reload: () => void reloadOrReport(() => reloader.reload("recovery")),
		log: logDaemonError,
		exit: exitDaemon,
	});
	const pruneRoutes = createCachedRoutePruner({
		stamp: () => routesFileStamp(getRoutesPath()),
		// Strict: an unreadable registry must reach the reloader as a failure,
		// not as an empty list it would serve as "no routes".
		prune: () => pruneHostRoutes({ strict: true }),
		isAlive: isProcessAlive,
		now: Date.now,
	});
	const reloader: HostsReloader = createHostsReloader({
		pruneRoutes,
		certificateFingerprint,
		describeCertificateGap,
		readCertificatePair,
		certificateServes,
		startProxy: (input) =>
			startLocalProxy({
				...input,
				hostnames: LOOPBACK_HOSTNAMES,
				httpsPort: HOSTS_HTTPS_PORT,
				httpPort: HOSTS_HTTP_PORT,
				refresh: () => reloadOrReport(() => reloader.refresh()),
				staleAfterMs: RELOAD_STALL_MS,
				onStale,
			}),
		syncHostsFile: shouldSyncHostsFile() ? syncHostsFile : undefined,
		log: logDaemonError,
		now: Date.now,
		onIdleExit: () => exitDaemon(0),
		onRequest: activity.note,
		service,
	});

	const onStop = () => {
		reloader.stop();
		exitDaemon(0);
	};
	process.on("SIGINT", onStop);
	process.on("SIGTERM", onStop);

	await reloadOrReport(() => reloader.reload("startup"));
	await activity.flush();

	for (;;) {
		// Picks up what no refresh announces, such as a route whose owner died.
		await Bun.sleep(RELOAD_INTERVAL_MS);
		await reloadOrReport(() => reloader.reload("poll"));
		await activity.flush();
	}
}
