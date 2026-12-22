import { isDefined } from "hanzio";
import type {
	AppConfig,
	EnvInputFile,
	EnvValues,
	EnvVarsBuilder,
	EnvVarsContext,
	HostsOptionsLike,
	HostsRuntime,
	NamedHost,
	NamedHostsActivation,
	PortAllocationMode,
	ResolvedApp,
	ResolvedApps,
	ResolvedLink,
	ResolvedLinkConfig,
	ResolvedService,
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
	computeDevIdentity,
	computeLoopbackUrls,
	computeUrls,
	type PortMap,
	type UrlMap,
} from "./ports";
import { hostsMode, profileHostsMode, profileUrlHost } from "./runtime-flags";
import { workspaceId } from "./workspace-identity";

type AnyServices = Record<string, ServiceConfig>;
type AnyApps = Record<string, AppConfig>;
/** A config's `env`, written for its own keys, which nothing here knows. */
type ConfigEnvBuilder = (...args: never[]) => EnvValues;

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
	env?: ConfigEnvBuilder;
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
	readonly ports: PortMap;
	/** App and service URLs on their ports, before any named host. */
	readonly plainUrls: UrlMap;
	readonly loopbackUrls: UrlMap;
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
export function resolveCheckoutView(
	config: CheckoutConfig<AnyServices, AnyApps>,
	root: string,
	{ suffix }: { suffix?: string } = {},
): CheckoutView<AnyServices, AnyApps> {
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
		ports: portPlan.ports,
		plainUrls: computeUrls(
			services,
			apps,
			portPlan.ports,
			localIp,
			profileUrlHost(config.requireLocalHttps),
		),
		loopbackUrls: computeLoopbackUrls(services, apps, portPlan.ports),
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
export interface SharedEnvSource {
	readonly config: {
		env?: ConfigEnvBuilder;
		activeApps?: ReadonlySet<string>;
	};
	/** Effective active apps for this run (including any explicit `onlyApps` selection). */
	readonly activeApps?: ReadonlySet<string>;
	readonly projectName: string;
	readonly workspaceId: string;
	readonly localIp: string;
	readonly portOffset: number;
	readonly services: Readonly<Record<string, ResolvedService>>;
	readonly apps: Readonly<Record<string, ResolvedApp>>;
	readonly ports: PortMap;
	readonly urls: UrlMap;
	readonly loopbackUrls: UrlMap;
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
export function envOverlayContext(
	source: SharedEnvSource,
	extras: SharedEnvExtras,
): EnvVarsContext<AnyServices, AnyApps> {
	const activeApps = source.activeApps ?? source.config.activeApps;
	return {
		env: source.inputEnv.merged,
		projectName: source.projectName,
		workspaceId: source.workspaceId,
		localIp: source.localIp,
		portOffset: source.portOffset,
		publicUrls: extras.publicUrls,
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

function buildBaseSharedEnv(
	source: SharedEnvSource,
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

/** `shared` under what the config's `env` returns. */
function withConfigEnv(
	shared: EnvValues,
	source: SharedEnvSource,
	extras: SharedEnvExtras,
): EnvValues {
	return mergeSharedEnvWithOverlay(
		shared,
		source.config.env as EnvVarsBuilder<AnyServices, AnyApps> | undefined,
		source.ports,
		source.urls,
		envOverlayContext(source, extras),
	);
}

/**
 * The environment every process of a run shares, and what `getEnvVar`
 * answers from: computed names, captures, the declared input beneath them,
 * the config's `env` overlay above, and `buncargo env set` last.
 */
export function sharedEnv(
	source: SharedEnvSource,
	extras: SharedEnvExtras,
): EnvValues {
	const shared = buildBaseSharedEnv(
		source,
		extras,
		capturedEnv(source.apps, extras.captured),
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

	const merged = withConfigEnv(
		{ ...source.inputEnv.declared, ...shared },
		source,
		extras,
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
export function exportableSharedEnv(
	source: SharedEnvSource,
	extras: SharedEnvExtras,
): EnvValues {
	const shared = buildBaseSharedEnv(
		source,
		extras,
		publicCapturedEnv(source.apps, extras.captured),
	);

	const merged = withConfigEnv(shared, source, extras);
	for (const secretKey of secretCaptureEnvKeys(source.apps)) {
		delete merged[secretKey];
	}
	return merged;
}
