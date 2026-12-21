import {
	ensureHostsReady,
	identityRouteOwners,
	loadHostRoutes,
	machineMkcert,
	OVERLAY_HOSTS_PROTOCOL,
	readCertStat,
	removeHostRoutes,
	routesFromPlan,
	type SyncCertificateResult,
	syncCertificateForRoutes,
	toHostsUserMessage,
	upsertHostRoutes,
	waitForDaemonRoutes,
	withdrawHostRoutes,
} from "../core/hosts";
import type { DaemonRouteCheck } from "../core/hosts/daemon-client";
import { isCaTrusted } from "../core/hosts/mkcert";
import type { HostsEnableResult } from "../core/hosts/onboarding";
import { certificateHostnames } from "../core/hosts/plan";
import type { HostsRoute, RouteOwners } from "../core/hosts/registry";
import {
	activateTailscaleServe,
	releaseTailscaleServe,
	tailscaleServeDeps,
} from "../core/hosts/tailscale-serve";
import { readCurrentProcessIdentityAsync } from "../core/process-identity";
import type { HostsRuntime, NamedHostsActivation } from "../types";

const HOSTS_FALLBACK = "Named URLs unavailable:";

/** The environment whose named hosts a run switches: its plan, and the switch. */
export interface NamedHostsTarget {
	readonly root: string;
	readonly hosts: HostsRuntime | null;
	readonly ports: object;
	setNamedHostsActive(active: boolean, extras?: NamedHostsActivation): void;
}

/** The machine edges of {@link activateNamedHosts}: the daemon, certificate and owners. */
export interface NamedHostsDeps {
	ensureHostsReady: (required: boolean) => Promise<HostsEnableResult>;
	syncCertificateForRoutes: (options?: {
		include?: string[];
		root?: string;
	}) => Promise<SyncCertificateResult>;
	waitForDaemonRoutes: (hostnames: string[]) => Promise<DaemonRouteCheck>;
	owners: RouteOwners;
}

export const machineNamedHostsDeps: NamedHostsDeps = {
	ensureHostsReady: async (requireLocalHttps) => {
		const result = await ensureHostsReady({ hosts: true, requireLocalHttps });
		if (requireLocalHttps && result.ok && (!result.caPath || !isCaTrusted())) {
			return {
				ok: false,
				reason: "failed",
				message: "Local CA missing or untrusted. Run `buncargo hosts install`.",
			};
		}
		return result;
	},
	syncCertificateForRoutes: (options) =>
		syncCertificateForRoutes(machineMkcert, options),
	waitForDaemonRoutes,
	owners: identityRouteOwners,
};

function isCertUnchanged(sync: SyncCertificateResult): boolean {
	if (sync.minted || !sync.certStat) return false;
	const current = readCertStat();
	return (
		current !== undefined &&
		current.mtimeMs === sync.certStat.mtimeMs &&
		current.ino === sync.certStat.ino
	);
}

/**
 * Claim this run's named `.localhost` routes and switch `env.urls` over to them.
 *
 * A profile requiring local HTTPS fails after withdrawing its routes. Other
 * profiles continue on `http://localhost:port` when activation fails.
 *
 * Returns the warnings to surface rather than printing them, because a run that
 * goes on to take over another one activates a second time, and only the last
 * attempt describes the URLs the banner prints.
 *
 * `takeover` names the apps this run has just taken from another run of the
 * same checkout. Their routes change owner, so that run's exit cannot delete
 * them.
 */
export async function activateNamedHosts(
	env: NamedHostsTarget,
	options: {
		enabled: boolean;
		signal?: AbortSignal;
		takeover?: readonly string[];
	},
	deps: NamedHostsDeps,
): Promise<string[]> {
	if (!env.hosts) return [];

	const { hosts } = env;
	const required = hosts.requireLocalHttps === true;
	if (hosts.mode === "tailscale") {
		return options.enabled ? activateTailscaleHosts(env, hosts, options) : [];
	}

	// Named hosts still work, but something about the setup will bite later.
	const notes: string[] = [];
	// Every way out on `localhost:port` withdraws what this checkout has
	// registered (unless another live run of it holds them), or `env` and
	// `getEnvVar` read them as live named URLs. A failed retry must also clear
	// the first attempt's named URLs from `env.urls`, or the banner prints
	// them beside this warning.
	const fallBack = async (reason?: string): Promise<string[]> => {
		try {
			await withdrawHostRoutes({ root: env.root, pid: process.pid });
		} catch {
			// An unreadable registry: activation reports it, or had nothing to.
		}
		env.setNamedHostsActive(false);
		if (required) {
			const detail =
				reason ??
				notes.at(-1) ??
				"Check options.hosts and run `buncargo hosts install`.";
			throw new Error(`This profile requires local HTTPS. ${detail}`);
		}

		return reason === undefined
			? notes
			: [...notes, `${HOSTS_FALLBACK} ${reason}`];
	};

	if (!options.enabled)
		return fallBack(required ? "Remove --no-hosts." : undefined);
	if (required && hosts.plan.length === 0)
		return fallBack("No named hosts are configured.");
	notes.push(...(hosts.warnings ?? []));

	options.signal?.throwIfAborted();
	const result = await deps.ensureHostsReady(required);
	options.signal?.throwIfAborted();

	if (!result.ok) {
		return fallBack(
			!required && result.reason === "disabled" ? undefined : result.message,
		);
	}

	notes.push(...(result.notes ?? []));

	try {
		// Widen the certificate before publishing, not after. The daemon polls
		// the registry every second, so a hostname that lands first is a
		// hostname it tries to serve with a certificate that omits it.
		const firstSync = await deps.syncCertificateForRoutes({
			// Wildcards as well as this run's exact hostnames, so the next
			// worktree of this project is already covered and needs no remint,
			// and remembered under this root, so the coverage survives the
			// project not running.
			include: certificateHostnames(hosts.plan, hosts.tld),
			root: env.root,
		});

		// App routes die with this process; service routes outlive it. A
		// hostname a live owner elsewhere holds stays on `localhost:port`
		// alone, with a warning naming that owner.
		options.signal?.throwIfAborted();
		const conflicts = await upsertHostRoutes(
			routesFromPlan(hosts.plan, {
				root: env.root,
				pid: process.pid,
				processIdentity: await readCurrentProcessIdentityAsync(),
			}),
			{ takeover: new Set(options.takeover), owners: deps.owners },
		);

		const held = new Set(conflicts.map((conflict) => conflict.hostname));
		notes.push(
			...conflicts.map((conflict) => `${HOSTS_FALLBACK} ${conflict.message}`),
		);

		const hostnames = hosts.plan
			.map((entry) => entry.hostname)
			.filter((hostname) => !held.has(hostname));
		if (hostnames.length === 0 || (required && held.size > 0))
			return fallBack();

		// Mint again now that this run's routes are on disk, unless the first
		// pass did not mint and the leaf file's `(mtimeMs, ino)` is unchanged
		// (proving no concurrent run reminted in the gap).
		options.signal?.throwIfAborted();
		if (!isCertUnchanged(firstSync)) {
			await deps.syncCertificateForRoutes();
		}
		options.signal?.throwIfAborted();

		// Registering a route only writes a file. Advertised before the daemon
		// picks it up, the banner's https URLs hit our own 404 page, so the
		// switch waits for the proxy to confirm it serves them.
		const serving = await deps.waitForDaemonRoutes(hostnames);
		if (!serving.ok) return fallBack(serving.reason);

		const hasOverlay = hosts.plan.some((entry) => entry.overlay?.length);
		if (
			hasOverlay &&
			serving.protocol !== undefined &&
			serving.protocol < OVERLAY_HOSTS_PROTOCOL
		) {
			notes.push(
				`Installed named-hosts daemon (protocol ${serving.protocol}) does not support app.overlay. Run \`buncargo hosts install\` to update it.`,
			);
		}

		options.signal?.throwIfAborted();
		env.setNamedHostsActive(true, {
			caPath: result.caPath,
			...(held.size === 0 ? {} : { hostnames }),
		});
	} catch (error) {
		options.signal?.throwIfAborted();
		return fallBack(toHostsUserMessage(error));
	}

	return notes;
}

/**
 * `BUNCARGO_HOSTS=tailscale`: serve each app on its own HTTPS port of the
 * machine's Tailscale name, and switch `env.urls` to the apps Tailscale
 * answers for. An app it does not answer for keeps its plain URL, with a
 * `Named URLs unavailable:` warning, which `dev --detach` repeats.
 */
async function activateTailscaleHosts(
	env: NamedHostsTarget,
	hosts: HostsRuntime,
	options: { signal?: AbortSignal; takeover?: readonly string[] },
): Promise<string[]> {
	const unavailable = (reason: string) => `${HOSTS_FALLBACK} ${reason}`;

	options.signal?.throwIfAborted();
	const apps = hosts.plan
		.filter((entry) => entry.kind === "app")
		.map((entry) => ({ name: entry.name, port: entry.targetPort }));

	try {
		const result = await activateTailscaleServe(
			{
				root: env.root,
				pid: process.pid,
				processIdentity: await readCurrentProcessIdentityAsync(),
				apps,
				blockPorts: Object.values(env.ports as Record<string, number>),
				takeover: new Set(options.takeover),
			},
			tailscaleServeDeps(),
		);
		options.signal?.throwIfAborted();
		env.setNamedHostsActive(Object.keys(result.urls).length > 0, {
			tailscaleUrls: result.urls,
		});
		const overlayNote = hosts.plan.some((entry) => entry.overlay?.length)
			? [
					"app.overlay only injects scripts through the local hostsd proxy and is ignored in Tailscale mode.",
				]
			: [];
		return [
			...(hosts.warnings ?? []),
			...result.notes,
			...overlayNote,
			...result.fallbacks.map(unavailable),
		];
	} catch (error) {
		// The record's lock or file, never Tailscale itself: that degrades
		// inside. The run goes on with its plain URLs either way.
		options.signal?.throwIfAborted();
		env.setNamedHostsActive(false);
		return [unavailable(toHostsUserMessage(error))];
	}
}

function routeOwnedByThisRun(
	existing: HostsRoute,
	wanted: HostsRoute,
): boolean {
	if (existing.kind !== "app" || wanted.kind !== "app") return false;
	return (
		existing.hostname === wanted.hostname &&
		existing.port === wanted.port &&
		existing.name === wanted.name &&
		existing.root === wanted.root &&
		existing.pid === wanted.pid &&
		existing.processIdentity === wanted.processIdentity &&
		JSON.stringify(existing.overlay) === JSON.stringify(wanted.overlay)
	);
}

/**
 * Claim one app's route again when it restarts in a run serving named hosts.
 *
 * A run that took this app over moved its route to itself, and that run's
 * exit deleted it; restarted here, the app would serve a named URL that 404s.
 * A route another live run of this checkout holds stays that run's.
 *
 * Returns why the route could not be claimed, for the app's output: the
 * restart goes ahead on its named URL either way, and a silent failure here
 * is a URL that 404s with nothing saying why.
 */
export async function reclaimAppRoute(
	env: { root: string; hosts: HostsRuntime | null },
	name: string,
): Promise<string | undefined> {
	if (!env.hosts?.active) return undefined;
	if (env.hosts.mode === "tailscale") {
		await reclaimTailscaleApp(env.root, env.hosts, name);
		return undefined;
	}

	const routes = routesFromPlan(env.hosts.plan, {
		root: env.root,
		pid: process.pid,
		processIdentity: await readCurrentProcessIdentityAsync(),
	}).filter((route) => route.kind === "app" && route.name === name);
	if (routes.length === 0) return undefined;

	try {
		// Common case (file-watch restart, no takeover): every route is already
		// this run's, so skip the registry lock and prune pass.
		const current = await loadHostRoutes({ strict: true });
		const intact = routes.every((wanted) =>
			current.some((existing) => routeOwnedByThisRun(existing, wanted)),
		);
		if (intact) return undefined;

		const [conflict] = await upsertHostRoutes(routes, {
			owners: identityRouteOwners,
		});
		return conflict && `${HOSTS_FALLBACK} ${conflict.message}`;
	} catch (error) {
		return `${HOSTS_FALLBACK} ${toHostsUserMessage(error)}`;
	}
}

/**
 * The Tailscale side of {@link reclaimAppRoute}: an entry another run took
 * over and then removed is added back. One that a live run of this checkout
 * holds stays that run's; an intact one costs two reads and a probe.
 */
async function reclaimTailscaleApp(
	root: string,
	hosts: HostsRuntime,
	name: string,
): Promise<void> {
	const app = hosts.plan.find(
		(entry) => entry.kind === "app" && entry.name === name,
	);
	if (!app || !hosts.tailscaleUrls[name]) return;
	try {
		await activateTailscaleServe(
			{
				root,
				pid: process.pid,
				processIdentity: await readCurrentProcessIdentityAsync(),
				apps: [{ name, port: app.targetPort }],
				blockPorts: [],
				takeover: new Set(),
			},
			tailscaleServeDeps(),
		);
	} catch {
		// Best-effort, like the route: activation already reported the setup.
	}
}

/**
 * Drop the app routes this process owns and revert `env.urls` to localhost.
 */
export async function releaseNamedHosts(
	env: NamedHostsTarget,
): Promise<string[]> {
	if (!env.hosts) return [];
	if (env.hosts.mode === "tailscale") {
		const warnings = await releaseTailscaleServe(
			{ root: env.root, pid: process.pid },
			tailscaleServeDeps(),
		);
		env.setNamedHostsActive(false);
		return warnings;
	}

	try {
		await removeHostRoutes(
			(route) =>
				route.root === env.root &&
				route.kind === "app" &&
				route.pid === process.pid,
		);
	} catch {
		// registry is best-effort
	}

	env.setNamedHostsActive(false);
	return [];
}
