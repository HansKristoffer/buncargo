import type {
	AppConfig,
	AppOverlayConfig,
	SecretsScopeInput,
	TypedAppDefinitions,
} from "./app";
import type {
	CheckConfig,
	GeneratedFileConfig,
	PredeployConfig,
	PreflightStep,
	ProfileConfig,
	SetupCheck,
	TaskConfig,
	TypecheckConfig,
} from "./commands";
import type {
	ComputedLoopbackUrls,
	ComputedPorts,
	ComputedPublicUrls,
	ComputedUrls,
} from "./computed";
import type { DevEnvironment } from "./environment";
import type { DevHooks } from "./hooks";
import type { BuncargoIntegration, IntegrationAdds } from "./integrations";
import type { LinkConfig, ProfileLinkOverride, ResolvedLinks } from "./links";
import type { MigrationConfig, PrismaConfig, SeedConfig } from "./preparation";
import type { DockerComposeGenerationOptions, ServiceConfig } from "./service";
import type { ConcreteStringKeys } from "./type-utils";

/**
 * How ports are allocated for checkouts: `"offset"` (default) adds one offset
 * per checkout to every base port, `"slab"` packs a checkout's ports into one
 * contiguous block from `10000` up.
 */
export type PortAllocationMode = "offset" | "slab";

/** Options for the dev environment. */
export interface DevOptions<
	TServices extends Record<string, ServiceConfig> = Record<
		string,
		ServiceConfig
	>,
	TApps extends Record<string, AppConfig> = Record<string, AppConfig>,
> {
	/**
	 * Give each worktree its own ports and Docker Compose project (containers,
	 * networks, volumes). Default: true. `false` intentionally shares Docker
	 * state across worktrees.
	 */
	worktreeIsolation?: boolean;
	/**
	 * Port allocation strategy for checkouts. Default: `"offset"`.
	 * Overridable via `BUNCARGO_PORT_MODE`.
	 */
	portMode?: PortAllocationMode;
	/**
	 * How long `buncargo dev` holds the containers after it exits, in ms; `false`
	 * keeps them. Default: 180000 (3 minutes). A library `start()` keeps its
	 * containers unless the script asks for a hold with
	 * `claimRun({ idleTimeoutMs })`.
	 */
	autoShutdown?: number | false;
	/** Default verbose setting for all operations. Default: true */
	verbose?: boolean;
	/**
	 * What `buncargo dev` does when an app does not become ready.
	 * `"keep-others"` (default) stops that app and keeps the rest running, unless
	 * an app `startAfter`s it. `"stop-run"` ends the run, as `ci` and a library
	 * `start()` always do.
	 */
	onAppFailure?: "keep-others" | "stop-run";
	/**
	 * The app that `buncargo open`, BuncargoBar's Open button and the TUI's `o`
	 * open. Default: the app no other selected app requires. Only when set does
	 * it also get the bare named host (`myapp.localhost`).
	 */
	primaryApp?: Extract<keyof TApps, string>;
	/**
	 * Named `.localhost` HTTPS URLs via the shared loopback proxy.
	 * `true` uses defaults. Off in CI or when `BUNCARGO_HOSTS=0`.
	 */
	hosts?: boolean | HostsOptions<TServices>;
	/**
	 * Dotenv files to keep in step with the allocated ports, for tooling that
	 * reads `.env` instead of inheriting buncargo's environment. `true` uses
	 * `.env`; an array covers multi-package repos. Default: off.
	 */
	envFile?: EnvFileOption;
	/** Root-relative dotenv defaults, loaded after config evaluation; later files win. */
	envFiles?: readonly EnvInputFile[];
	/**
	 * Gitignored files every checkout needs, usually dotenvs: one copy per
	 * machine, copied into each checkout before `envFiles` are read. Local edits
	 * are never overwritten. Manage them with `buncargo files`.
	 */
	checkoutFiles?: readonly CheckoutFile[];
}

/** One or more dotenv targets accepted by {@link DevOptions.envFile}. */
export type EnvFileOption =
	boolean | string | EnvFileOptions | readonly (string | EnvFileOptions)[];

/** Options for {@link DevOptions.envFile}. */
export interface EnvFileOptions {
	/** Dotenv to sync, relative to the repo root. Default: `.env` */
	path?: string;
	/** Template copied in when `path` does not exist yet, e.g. `.env.example`. */
	createFrom?: string;
	/**
	 * Extra keys to sync, for a name buncargo cannot derive. A key absent from
	 * the file is not added. Only `loopbackUrls` is offered: tooling that reads
	 * a dotenv does not trust a named `https://` host.
	 */
	values?: (
		ports: Readonly<Record<string, number>>,
		loopbackUrls: Readonly<Record<string, string>>,
	) => Record<string, string | number | undefined>;
}

/** Options for named local HTTPS URLs. */
export interface HostsOptions<
	TServices extends Record<string, ServiceConfig> = Record<
		string,
		ServiceConfig
	>,
> {
	/** DNS suffix. Default: `localhost`. Multi-label values like `dev.example.com` are allowed. */
	tld?: string;
	/**
	 * HTTP Docker UIs to name. Default: `mailpit` and `typesense`.
	 * `true` names every HTTP-capable service.
	 */
	services?: readonly Extract<keyof TServices, string>[] | true;
}

// `HostsOptions<T>` is not assignable to another instantiation of itself, but
// is to this.
/** {@link HostsOptions} with its keys widened to `string`. */
export type HostsOptionsLike = {
	tld?: string;
	services?: readonly string[] | true;
};

/** One named hostname mapped to a local listen port. */
export interface NamedHost {
	kind: "app" | "service";
	name: string;
	hostname: string;
	/** The same hostname without the worktree label: what certificates cover, so a new worktree needs no new one. */
	baseHostname: string;
	targetPort: number;
	/** Resolved HTML route script overlays (`script` is an absolute file path). */
	overlay?: readonly AppOverlayConfig[];
}

/** Runtime named-hosts state on a {@link DevEnvironment}. */
export interface HostsRuntime {
	/** The active profile requires every planned route on the local HTTPS daemon. */
	requireLocalHttps?: boolean;
	plan: NamedHost[];
	active: boolean;
	tld: string;
	caPath?: string;
	/**
	 * `loopback` serves `https://*.<tld>` through the hosts daemon, `tailscale`
	 * (`BUNCARGO_HOSTS=tailscale`) each app on its own HTTPS port of the
	 * machine's Tailscale name.
	 */
	mode: "loopback" | "tailscale";
	/** In `tailscale` mode, each served app's URL. Apps missing here keep their plain URL. */
	tailscaleUrls: Record<string, string>;
	/** Configuration warnings about `options.hosts` (e.g. non-browsable services listed). */
	warnings?: readonly string[];
}

/** What `setNamedHostsActive` switches `urls` to, besides on or off. */
export interface NamedHostsActivation {
	/** The loopback daemon's CA, for `NODE_EXTRA_CA_CERTS`. */
	caPath?: string;
	/** Loopback mode: the plan's hostnames that are served; all of them when absent. */
	hostnames?: readonly string[];
	/** Tailscale mode: the URL of each served app. */
	tailscaleUrls?: Record<string, string>;
}

/** One entry of {@link DevOptions.envFiles}: a root-relative path, or one marked optional. */
export type EnvInputFile = string | { path: string; optional?: boolean };

/** One entry of {@link DevOptions.checkoutFiles}: a root-relative path, or one with options. */
export type CheckoutFile =
	| string
	| {
			path: string;
			/** Copied in when neither this checkout nor the file store has the file, e.g. `.env.example`. */
			template?: string;
			/** Kept on this machine only: never exported or synced to another. */
			machine?: boolean;
	  };

/** Env values a config may declare or compute. `undefined` entries are dropped, so `process.env.X` passes straight through. */
export type EnvValues = Record<string, string | number | undefined>;

/** Third argument to {@link EnvVarsBuilder}. */
export type EnvVarsContext<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
	TLinks extends Record<string, LinkConfig> = Record<string, LinkConfig>,
> = {
	projectName: string;
	localIp: string;
	portOffset: number;
	/** Root dotenv defaults overlaid by inherited environment, resolved after config evaluation. */
	env?: Readonly<Record<string, string>>;
	workspaceId?: string;
	publicUrls: ComputedPublicUrls<TServices, TApps>;
	/** `http://localhost:<port>` URLs, never rewritten by named hosts */
	loopbackUrls: ComputedLoopbackUrls<TServices, TApps>;
	/** Values apps printed, by capture name (see `AppConfig.captures`). */
	captured?: Readonly<Record<string, string>>;
	/** Live state of linked repos declared under `links`, by alias. */
	links: ResolvedLinks<TLinks>;
	/** Set when the active profile restricts the config to a subset of apps (expanded with dependencies). */
	activeApps?: ReadonlySet<string>;
};

/** Builds the `env` overlay. The keys it returns are what `getEnvVar` accepts beyond the computed names. */
export type EnvVarsBuilder<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
	TEnv extends EnvValues = EnvValues,
	TLinks extends Record<string, LinkConfig> = Record<string, LinkConfig>,
> = (
	ports: ComputedPorts<TServices, TApps>,
	urls: ComputedUrls<TServices, TApps>,
	ctx: EnvVarsContext<TServices, TApps, TLinks>,
) => TEnv;

/** Keys of a narrowly inferred `env` overlay; none for a wide {@link EnvValues}, or every string would be a legal `getEnvVar` name. */
export type OverlayEnvVarNames<TEnv> = ConcreteStringKeys<TEnv>;

/**
 * Local deny-by-default proxy for a run's outbound HTTP, HTTPS and gRPC, so dev
 * credentials cannot accidentally reach external APIs. It covers clients that
 * honor `HTTP_PROXY` / `HTTPS_PROXY`.
 */
export interface EgressGuardConfig {
	/** Enable the egress proxy. Default: `true` when this object is provided. */
	enabled?: boolean;
	/** External hosts let through: `"app.example.com"`, `host:port` or `"*.example.com"`. Loopback and `*.localhost` always are. */
	allow?: readonly string[];
	/**
	 * Env or secret keys holding URLs whose hosts are let through, for a host
	 * known only once secrets load (`["UNLEASH_SERVER_API_URL"]`). A key that is
	 * unset or holds no URL is reported and lets nothing through.
	 */
	allowHostsOf?: readonly string[];
	/** `"block"` (default) answers other requests with HTTP 403; `"warn"` logs and forwards them. */
	mode?: "block" | "warn";
	/** Restrict proxy injection to these app names. Default: all apps. */
	apps?: readonly string[];
}

/** Egress guard setting on a config or profile (`false` disables an inherited guard). */
export type EgressGuardOption = boolean | EgressGuardConfig;

/** Main configuration for the dev environment. */
export interface DevConfig<
	TServices extends Record<string, ServiceConfig> = Record<
		string,
		ServiceConfig
	>,
	TApps extends Record<string, AppConfig> = Record<string, AppConfig>,
	TEnv extends EnvValues = EnvValues,
	TLinks extends Record<string, LinkConfig> = Record<string, LinkConfig>,
> {
	/** Prefix for Docker project name (e.g., 'myapp' -> 'myapp-main') */
	projectPrefix: string;
	/** Docker Compose services to manage. */
	services: TServices;
	/** Applications to start. */
	apps?: TApps;
	/**
	 * Cross-repo links to other buncargo projects' live runs, read as
	 * `ctx.links.<alias>` in `env`, `envVars`, hooks and generated files. Pin a
	 * worktree with `buncargo links pin`.
	 */
	links?: TLinks;
	/**
	 * Shared env var names to publish to linked checkouts
	 * (`ctx.links.<alias>.env`), in plain text in `~/.buncargo/runs.json`: never
	 * list secrets or credentials here.
	 */
	exportEnv?: readonly string[];
	/**
	 * Env shared by every process, over the computed ports and URLs. App-only
	 * values belong in `apps.<name>.envVars`.
	 */
	env?: EnvVarsBuilder<TServices, TApps, TEnv, TLinks>;
	/** Lifecycle hooks. */
	hooks?: DevHooks<TServices, TApps, TLinks>;
	/** Migrations run in order once containers are ready. */
	migrations?: MigrationConfig<TServices, TApps>[];
	/** Seed configuration. Runs after migrations, before servers. */
	seed?: SeedConfig<TServices, TApps>;
	/** Prisma configuration. When set, `dev.prisma` is available. */
	prisma?: PrismaConfig<TServices, TApps>;
	/** Additional options. */
	options?: DevOptions<TServices, TApps>;
	/** Scope defaults (single or layered). Set false to disable all buncargo secret fetching for this environment. */
	secrets?: SecretsScopeInput | false;
	/** Deny-by-default local proxy for outbound calls made with dev credentials (a profile may override it). */
	egressGuard?: EgressGuardOption;
	/**
	 * Variables removed from every process buncargo starts, for tools that change
	 * behaviour in an agent's shell: `["CLAUDECODE", "CODEX_SANDBOX"]`. The
	 * Prisma CLI keeps them: they are what it reads before a destructive Migrate
	 * action.
	 */
	unsetEnv?: readonly string[];
	/**
	 * Which Node runs the project's processes. Default: the `node` first on
	 * `PATH`. `"project"`: the newest install matching `.nvmrc` (else
	 * `.node-version`) under nvm, fnm, Volta, mise or asdf. With no match it
	 * warns and leaves `PATH` as it is.
	 */
	node?: "project";
	/** Docker Compose generation options. */
	docker?: DockerComposeGenerationOptions;
	/** Preconditions `buncargo dev` verifies before starting. */
	setupChecks?: readonly SetupCheck[];
	/** Steps `buncargo dev` runs with the terminal before it starts. */
	preflight?: readonly PreflightStep[];
	/** Files rendered from the run's ports, URLs and captures. */
	generatedFiles?: readonly GeneratedFileConfig[];
	/**
	 * Integrations (`buncargo/shopify`, `buncargo/expo`, …), applied in order
	 * before validation. The apps and services they add can be named wherever
	 * the config's own can.
	 */
	integrations?: readonly BuncargoIntegration<IntegrationAdds>[];
	/** Named scripts for `buncargo run <name>`. */
	tasks?: Record<
		string,
		TaskConfig<Extract<keyof TServices, string>, Extract<keyof TApps, string>>
	>;
	/** Directories `buncargo typecheck` adds to or leaves out of discovery. */
	typecheck?: TypecheckConfig;
	/** Gates and test settings for `buncargo check`. */
	check?: CheckConfig;
	/** Hooks and settings for `buncargo predeploy`. */
	predeploy?: PredeployConfig;
	/**
	 * Named profiles for `buncargo dev --profile=<name>` ({@link ProfileConfig}).
	 * A bare `buncargo dev` runs the one named `default`; a named one replaces it.
	 */
	profiles?: Record<
		string,
		ProfileConfig<Extract<keyof TApps, string>, TServices, TApps, TLinks>
	>;
}

/** A {@link DevConfig} whose apps may only name the config's own services and apps: what `defineDevConfig` takes and returns. */
export type DevConfigInput<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
	TEnv extends EnvValues = EnvValues,
	TLinks extends Record<string, LinkConfig> = Record<string, LinkConfig>,
> = DevConfig<
	TServices,
	TypedAppDefinitions<TServices, TApps, never, never, TLinks>,
	TEnv,
	TLinks
>;

// `keyof T` inverts variance, so `DevOptions<{ api: … }>` is not assignable to
// `DevOptions<Record<string, …>>` until its keys are widened to `string`.
export type AnyDevOptions = Omit<DevOptions, "primaryApp" | "hosts"> & {
	primaryApp?: string;
	hosts?: boolean | HostsOptionsLike;
};

/** {@link PrismaConfig} with its names widened to `string` and `generateCheck`'s context erased. */
type AnyPrismaConfig = Omit<
	PrismaConfig,
	"service" | "urlEnvVar" | "generateCheck"
> & {
	service?: string;
	urlEnvVar?: string | readonly string[];
	generateCheck?:
		"schema-hash" | ((...args: never[]) => boolean | Promise<boolean>);
};

/** {@link DevHooks} with the hook names kept but their context erased. */
type AnyDevHooks = {
	[
		K in keyof DevHooks<
			Record<string, ServiceConfig>,
			Record<string, AppConfig>
		>
	]?: (...args: never[]) => void | Promise<void>;
};

/** {@link SeedConfig} with `check`'s context erased and key arrays widened. */
type AnyDevSeedConfig = Omit<
	SeedConfig<Record<string, ServiceConfig>, Record<string, AppConfig>>,
	"check" | "requiredServices" | "afterApps"
> & {
	requiredServices?: readonly string[];
	afterApps?: readonly string[];
	check?: (...args: never[]) => Promise<boolean>;
};

/** {@link ProfileConfig} with `env`'s builder context erased and link keys widened. */
export type AnyProfileConfig = Omit<ProfileConfig, "env" | "links"> & {
	env?: EnvValues | ((...args: never[]) => EnvValues);
	links?: Readonly<Record<string, ProfileLinkOverride | undefined>>;
};

/**
 * Any dev config, with service/app keys unknown: for a config loaded at runtime.
 * A read-only view: read its fields, but do not call `env`, hooks or
 * `seed.check` through it.
 */
// Their `never[]` parameters are what makes every concrete config assignable.
export type AnyDevConfig = Omit<
	DevConfig,
	"env" | "hooks" | "seed" | "options" | "prisma" | "profiles" | "links"
> & {
	links?: Readonly<Record<string, LinkConfig>>;
	env?: (...args: never[]) => EnvValues;
	hooks?: AnyDevHooks;
	seed?: AnyDevSeedConfig;
	options?: AnyDevOptions;
	prisma?: AnyPrismaConfig;
	profiles?: Record<string, AnyProfileConfig>;
};

/** Context passed to a config factory (`defineDevConfig((ctx) => ({ ... }))`). */
export interface DevConfigContext {
	/** Profile requested when loading this config, before applying the default. */
	readonly profile?: string;
	/** Canonical path of the active checkout / monorepo root. */
	readonly root: string;
	/** Directory containing the config file being loaded. */
	readonly configDir: string;
}

/** A config factory returning a {@link DevConfigInput}. */
export type DevConfigFactory<
	TServices extends Record<string, ServiceConfig> = Record<
		string,
		ServiceConfig
	>,
	TApps extends Record<string, AppConfig> = Record<string, AppConfig>,
	TEnv extends EnvValues = EnvValues,
	TLinks extends Record<string, LinkConfig> = Record<string, LinkConfig>,
> = (ctx: DevConfigContext) => DevConfigInput<TServices, TApps, TEnv, TLinks>;

type DevConfigObjectLike = {
	projectPrefix: string;
	services: Record<string, ServiceConfig>;
	apps?: Record<string, AppConfig>;
	links?: Readonly<Record<string, LinkConfig>>;
	// Lets `DevEnvironmentFor` recover the overlay type. Parameters are
	// contravariant: `never[]` keeps any concrete builder assignable.
	env?: (...args: never[]) => EnvValues;
};

/** Any concrete config type, as an object or a factory `(ctx) => defineDevConfig({ ... })`. */
export type DevConfigLike =
	DevConfigObjectLike | ((ctx: DevConfigContext) => DevConfigObjectLike);
