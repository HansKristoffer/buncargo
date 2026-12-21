import { isDefined } from "hanzio";
import type {
	AppConfig,
	ComputedLoopbackUrls,
	ComputedPorts,
	ComputedPublicUrls,
	ComputedUrls,
	EnvInputFile,
	EnvValues,
	EnvVarsBuilder,
	EnvVarsContext,
	HostsOptionsLike,
	HostsRuntime,
	NamedHost,
	NamedHostsActivation,
	PortAllocationMode,
	ResolvedApps,
	ResolvedLink,
	ResolvedLinkConfig,
	ResolvedServices,
	ServiceConfig,
} from "../types";
import {
	capturedEnv,
	publicCapturedEnv,
	secretCaptureEnvKeys,
} from "./captured-values";
import { buildSharedEnvValues, mergeSharedEnvWithOverlay } from "./env";
import { type EnvInput, loadEnvInput } from "./env-input";
import { applyEnvOverrides, readEnvOverrides } from "./env-overrides";
import { getCaPath } from "./hosts/mkcert";
import {
	applyHostPlanToUrls,
	nonBrowsableHostServiceWarnings,
	planNamedHosts,
} from "./hosts/plan";
import { readLiveNamedHostsSync } from "./hosts/route-owners";
import { readServedTailscaleUrlsSync } from "./hosts/tailscale-serve";
import { getLocalIp } from "./network";
import { type PortPlan, readPortPlan } from "./port-allocation";
import {
	asComputedLoopbackUrls,
	asComputedPorts,
	computeDevIdentity,
	computeLoopbackUrls,
	computeUrls,
	type UrlMap,
} from "./ports";
import { hostsMode, profileHostsMode, profileUrlHost } from "./runtime-flags";
import { workspaceId } from "./workspace-identity";

/** The parts of a resolved config (integrations applied) a checkout view reads. */
export interface CheckoutConfig<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
> {
	projectPrefix: string;
	requireLocalHttps?: boolean;
	services: ResolvedServices<TServices>;
	apps: ResolvedApps<TApps>;
	links?: Readonly<Record<string, ResolvedLinkConfig>>;
	env?: (...args: never[]) => EnvValues;
	options?: {
		envFiles?: readonly EnvInputFile[];
		worktreeIsolation?: boolean;
		portMode?: PortAllocationMode;
		hosts?: boolean | HostsOptionsLike;
		primaryApp?: string;
	};
}

/**
 * What a checkout's config resolves to before anything starts: identity,
 * the port plan as on disk, URLs, the named-host plan and the env input.
 * The run and `getEnvVar` both start from it, so they cannot drift.
 */
export interface CheckoutView<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
> {
	readonly root: string;
	readonly projectName: string;
	readonly projectSuffix: string | undefined;
	readonly worktree: boolean;
	readonly worktreeSuffix: string | null;
	readonly services: ResolvedServices<TServices>;
	readonly apps: ResolvedApps<TApps>;
	readonly localIp: string;
	readonly workspaceId: string;
	readonly portPlan: PortPlan;
	readonly ports: ComputedPorts<TServices, TApps>;
	/** App and service URLs on their ports, before any named host. */
	readonly plainUrls: UrlMap;
	readonly loopbackUrls: ComputedLoopbackUrls<TServices, TApps>;
	/** Empty when the config has no `options.hosts`. */
	readonly hostPlan: NamedHost[];
	/** Warnings about services listed in `options.hosts.services` that cannot get a named host. */
	readonly hostWarnings: string[];
	readonly inputEnv: EnvInput;
	/** `buncargo env set` values, applied on top of every computed environment. */
	readonly envOverrides: Readonly<Record<string, string>>;
}

/**
 * Resolve `config` for the checkout at `root`, reading the port plan, env
 * files and overrides and writing nothing. Every call returns new objects,
 * which the caller may mutate.
 */
export function resolveCheckoutView<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
>(
	config: CheckoutConfig<TServices, TApps>,
	root: string,
	options: { suffix?: string } = {},
): CheckoutView<TServices, TApps> {
	const { suffix } = options;
	const identity = computeDevIdentity({
		projectPrefix: config.projectPrefix,
		suffix,
		root,
		worktreeIsolation: config.options?.worktreeIsolation,
	});
	const { services, apps } = config;
	const portPlan = readPortPlan({
		projectPrefix: config.projectPrefix,
		projectName: identity.projectName,
		root,
		services,
		apps,
		suffix,
		worktreeName: identity.worktreeSuffix,
		worktreeIsolation: config.options?.worktreeIsolation,
		portMode: config.options?.portMode,
	});
	const localIp = config.requireLocalHttps ? "127.0.0.1" : getLocalIp();
	const envOverrides = readEnvOverrides(root);
	const hosts = config.options?.hosts;
	if (config.requireLocalHttps && !hosts) {
		throw new Error(
			"This profile requires local HTTPS. Enable options.hosts in dev.config.ts.",
		);
	}

	return {
		root,
		projectName: identity.projectName,
		projectSuffix: identity.projectSuffix,
		worktree: identity.worktree,
		worktreeSuffix: identity.worktreeSuffix,
		services,
		apps,
		localIp,
		workspaceId: workspaceId(root),
		portPlan,
		ports: asComputedPorts<TServices, TApps>(portPlan.ports),
		plainUrls: computeUrls(
			services,
			apps,
			portPlan.ports,
			localIp,
			profileUrlHost(config.requireLocalHttps),
		),
		loopbackUrls: asComputedLoopbackUrls<TServices, TApps>(
			computeLoopbackUrls(services, apps, portPlan.ports),
		),
		hostPlan: hosts
			? planNamedHosts({
					projectPrefix: config.projectPrefix,
					worktreeSuffix: identity.worktreeSuffix,
					root,
					apps,
					services,
					ports: portPlan.ports,
					hosts,
					// The bare hostname is the primary app's.
					primaryApp: config.options?.primaryApp,
				})
			: [],
		hostWarnings: nonBrowsableHostServiceWarnings(services, hosts),
		inputEnv: loadEnvInput(
			root,
			config.options?.envFiles,
			process.env,
			envOverrides,
		),
		envOverrides,
	};
}

/**
 * The named URLs a run of `root` serves right now, entry by entry: in
 * loopback mode each plan entry whose route a live run registered, in
 * Tailscale mode each app the run recorded Tailscale serving. Undefined when
 * none is. Synchronous, for `getEnvVar` inside a user's config.
 */
export function readLiveNamedUrls(
	root: string,
	plan: readonly NamedHost[],
	ports: Readonly<Record<string, number>>,
	requireLocalHttps?: boolean,
): NamedHostsActivation | undefined {
	if (plan.length === 0 || hostsMode() === "off") return undefined;
	// A live Serve owner takes precedence over service routes that can outlive
	// a previous loopback run. The caller's shell may use either mode.
	if (!requireLocalHttps) {
		const tailscaleUrls = readServedTailscaleUrlsSync(root, ports);
		if (Object.keys(tailscaleUrls).length > 0) return { tailscaleUrls };
	}

	const hostnames = readLiveNamedHostsSync(root, plan).map(
		(entry) => entry.hostname,
	);
	return hostnames.length > 0 ? { caPath: getCaPath(), hostnames } : undefined;
}

export function liveHostMode(live: NamedHostsActivation) {
	return live.tailscaleUrls ? "tailscale" : "loopback";
}

/**
 * A config's named hosts as a run holds them, active with `live` when a run
 * serves any. Null without `options.hosts`.
 */
export function namedHostsRuntime(
	hosts: boolean | HostsOptionsLike | undefined,
	plan: NamedHost[],
	live: NamedHostsActivation | undefined,
	warnings?: readonly string[],
	requireLocalHttps?: boolean,
): HostsRuntime | null {
	if (!hosts) return null;
	return {
		plan,
		active: live !== undefined,
		tld: typeof hosts === "object" ? (hosts.tld ?? "localhost") : "localhost",
		...(requireLocalHttps ? { requireLocalHttps: true } : {}),
		mode: live
			? liveHostMode(live)
			: profileHostsMode(requireLocalHttps) === "tailscale"
				? "tailscale"
				: "loopback",
		caPath: live?.caPath,
		tailscaleUrls: live?.tailscaleUrls ?? {},
		...(warnings?.length ? { warnings } : {}),
	};
}

/**
 * `plainUrls` with the named URLs `hosts` has active: Tailscale's per app,
 * or the loopback plan's entries, only `served` ones when given.
 */
export function namedUrls(
	plainUrls: UrlMap,
	hosts: HostsRuntime | null,
	served: ReadonlySet<string> | undefined,
): UrlMap {
	const urls = { ...plainUrls };
	if (!hosts?.active) return urls;
	if (hosts.mode === "tailscale") return { ...urls, ...hosts.tailscaleUrls };

	const plan = served
		? hosts.plan.filter((entry) => served.has(entry.hostname))
		: hosts.plan;
	applyHostPlanToUrls(urls, plan);
	return urls;
}

/** What one computed environment is built from: a view, or a run's context over one. */
export interface SharedEnvSource<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
> {
	readonly config: {
		env?: (...args: never[]) => EnvValues;
		activeApps?: ReadonlySet<string>;
	};
	/** Effective active apps for this run (including any explicit `onlyApps` selection). */
	readonly activeApps?: ReadonlySet<string>;
	readonly projectName: string;
	readonly workspaceId: string;
	readonly localIp: string;
	readonly portOffset: number;
	readonly services: ResolvedServices<TServices>;
	readonly apps: ResolvedApps<TApps>;
	readonly ports: ComputedPorts<TServices, TApps>;
	readonly urls: ComputedUrls<TServices, TApps>;
	readonly loopbackUrls: ComputedLoopbackUrls<TServices, TApps>;
	readonly inputEnv: EnvInput;
	readonly envOverrides: Readonly<Record<string, string>>;
}

/** The live state a computed environment adds to its source. */
export interface SharedEnvExtras {
	production?: boolean;
	publicUrls: Readonly<Record<string, string>>;
	captured: Readonly<Record<string, string>>;
	hosts: HostsRuntime | null;
	links?: Readonly<Record<string, ResolvedLink | undefined>>;
}

/** The context `env` and `envVars` callbacks receive. */
export function envOverlayContext<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
>(
	source: SharedEnvSource<TServices, TApps>,
	extras: SharedEnvExtras,
): EnvVarsContext<TServices, TApps> {
	const activeApps = source.activeApps ?? source.config.activeApps;
	return {
		env: source.inputEnv.merged,
		projectName: source.projectName,
		workspaceId: source.workspaceId,
		localIp: source.localIp,
		portOffset: source.portOffset,
		publicUrls: extras.publicUrls as ComputedPublicUrls<TServices, TApps>,
		loopbackUrls: source.loopbackUrls,
		captured: extras.captured,
		links: extras.links ?? {},
		...(activeApps !== undefined ? { activeApps } : {}),
	};
}

/**
 * The hosts Vite must accept for named URLs: every `.<tld>` name behind the
 * loopback daemon, or the machine names Tailscale serves apps under.
 */
function namedAllowedHosts(hosts: HostsRuntime | null): string[] {
	if (!hosts?.active) return [];
	if (hosts.mode === "loopback") return [`.${hosts.tld}`];
	const names = Object.values(hosts.tailscaleUrls).map(
		(url) => new URL(url).hostname,
	);
	return [...new Set(names)];
}

function buildBaseSharedEnv<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
>(
	source: SharedEnvSource<TServices, TApps>,
	extras: SharedEnvExtras,
	captured: Record<string, string>,
): EnvValues {
	const shared = buildSharedEnvValues({
		projectName: source.projectName,
		production: extras.production,
		services: source.services,
		ports: source.ports,
		urls: source.urls,
		loopbackUrls: source.loopbackUrls,
		publicUrls: extras.publicUrls,
	});
	Object.assign(shared, captured);
	shared.BUNCARGO_WORKSPACE_ID = source.workspaceId;
	if (extras.hosts?.active && extras.hosts.caPath) {
		shared.NODE_EXTRA_CA_CERTS = extras.hosts.caPath;
	}
	return shared;
}

/**
 * The environment every process of a run shares, and what `getEnvVar`
 * answers from: computed names, captures, the declared input beneath them,
 * the config's `env` overlay above, and `buncargo env set` last.
 */
export function sharedEnv<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
>(
	source: SharedEnvSource<TServices, TApps>,
	extras: SharedEnvExtras,
): EnvValues {
	const { apps, ports, urls } = source;
	const shared = buildBaseSharedEnv(
		source,
		extras,
		capturedEnv(apps, extras.captured),
	);

	// Vite answers 403 to a Host it does not know. Comma-separated: the
	// buncargo Vite plugin splits the list.
	const allowedHosts = [
		...new Set([
			...namedAllowedHosts(extras.hosts),
			profileUrlHost(extras.hosts?.requireLocalHttps),
		]),
	].filter(isDefined);
	if (allowedHosts.length > 0) {
		shared.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS = allowedHosts.join(",");
	}

	const merged = mergeSharedEnvWithOverlay(
		{ ...source.inputEnv.declared, ...shared },
		source.config.env as EnvVarsBuilder<TServices, TApps> | undefined,
		ports,
		urls,
		envOverlayContext(source, extras),
	);
	applyEnvOverrides(
		merged as Record<string, string>,
		source.envOverrides,
		source.inputEnv.declared,
	);
	return merged;
}

/**
 * The export-safe portion of {@link sharedEnv}: computed service/app URLs and
 * ports, non-secret captures, and values returned by `config.env`. Never
 * carries `.env` file passthroughs (`inputEnv.declared`), `buncargo env set`
 * overrides, Infisical secrets, or `secret: true` captures.
 */
export function exportableSharedEnv<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
>(
	source: SharedEnvSource<TServices, TApps>,
	extras: SharedEnvExtras,
): EnvValues {
	const { apps, ports, urls } = source;
	const shared = buildBaseSharedEnv(
		source,
		extras,
		publicCapturedEnv(apps, extras.captured),
	);

	const merged = mergeSharedEnvWithOverlay(
		shared,
		source.config.env as EnvVarsBuilder<TServices, TApps> | undefined,
		ports,
		urls,
		envOverlayContext(source, extras),
	);
	for (const secretKey of secretCaptureEnvKeys(apps)) {
		delete merged[secretKey];
	}
	return merged;
}
