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
import type { DevEnvironment, DevEnvironmentFor } from "./environment";
import type { DevHooks } from "./hooks";
import type { BuncargoIntegration, IntegrationAdds } from "./integrations";
import type { LinkConfig, ProfileLinkOverride, ResolvedLinks } from "./links";
import type { MigrationConfig, PrismaConfig, SeedConfig } from "./preparation";
import type { DockerComposeGenerationOptions, ServiceConfig } from "./service";
import type { ConcreteStringKeys } from "./type-utils";

/**
 * How ports are allocated for checkouts:
 * - `"offset"` (default): add a single checkout offset (`100..9000+`) to every configured base port.
 * - `"slab"`: pack every service, secondary port, app, and app `extraPorts` into a contiguous slab
 *   starting at `10000` (stride `32`, or a multiple of `32` for larger stacks), avoiding sparse
 *   base-port collisions and fitting ~711 checkouts below the Linux ephemeral port floor (`32768`).
 */
export type PortAllocationMode = "offset" | "slab";

/**
 * Options for the dev environment.
 *
 * App/service keys are checked against the config's own keys. The defaults keep
 * the standalone type usable for configs loaded at runtime, where keys are only
 * known as `string` and {@link validateConfig} does the checking instead.
 */
export interface DevOptions<
	TServices extends Record<string, ServiceConfig> = Record<
		string,
		ServiceConfig
	>,
	TApps extends Record<string, AppConfig> = Record<string, AppConfig>,
> {
	/**
	 * Enable worktree isolation. When true (default), each worktree gets:
	 * - unique ports (offset or slab)
	 * - unique Docker Compose project name (separate containers/networks/volumes)
	 *
	 * Set to false to intentionally share Docker state across worktrees.
	 */
	worktreeIsolation?: boolean;
	/**
	 * Port allocation strategy for checkouts. Default: `"offset"`.
	 * Overridable via `BUNCARGO_PORT_MODE`.
	 */
	portMode?: PortAllocationMode;
	/**
	 * Auto-shutdown after idle time in ms. Set to false to disable.
	 * Default: 180000 (3 minutes). Applies to `buncargo dev`; a library
	 * `start()` keeps its containers after the process exits unless the script
	 * asks for a hold with `claimRun({ idleTimeoutMs })`.
	 *
	 * Also how long containers are held after a clean exit, so raise it if you
	 * routinely stop and restart `dev` with a longer gap than this.
	 */
	autoShutdown?: number | false;
	/** Default verbose setting for all operations. Default: true */
	verbose?: boolean;
	/**
	 * What `buncargo dev` does when an app does not become ready.
	 * `"keep-others"` (default) stops that app and keeps the rest running, unless
	 * an app `startAfter`s it; `buncargo restart <app>` tries it again.
	 * `"stop-run"` ends the run, which is what `ci` and a library `start()`
	 * always do.
	 */
	onAppFailure?: "keep-others" | "stop-run";
	/**
	 * The app this project is "about": the one a menu bar Open button, the bare
	 * named hostname and any other "just show me the app" surface should pick.
	 *
	 * Defaults to the app no other selected app depends on. Its named host is
	 * the bare one (`web` → `myapp.localhost`).
	 */
	primaryApp?: Extract<keyof TApps, string>;
	/**
	 * Named `.localhost` HTTPS URLs via the shared loopback proxy.
	 * `true` uses defaults. Off in CI or when `BUNCARGO_HOSTS=0`.
	 */
	hosts?: boolean | HostsOptions<TServices>;
	/**
	 * Keep one or more dotenv files on disk in step with the allocated ports,
	 * for tooling that reads `.env` instead of inheriting buncargo's environment.
	 * `true` uses `.env`; pass a path, an options object, or an array of them
	 * for multi-package repos (`["core/.env", "emails/.env"]`). Off by default.
	 */
	envFile?: EnvFileOption;
	/** Root-relative dotenv defaults, loaded after config evaluation; later files win. */
	envFiles?: readonly EnvInputFile[];
	/**
	 * Gitignored files every checkout needs, usually dotenvs. Buncargo keeps
	 * one copy per machine and copies it into each checkout before anything
	 * reads `envFiles`, keeps those copies current and never overwrites local
	 * edits. Manage them with `buncargo files`.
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
	 * Extra keys to sync, merged over the computed ones.
	 *
	 * For a name buncargo cannot derive, such as a second connection string for
	 * the same database or a URL with a path suffix. Only `loopbackUrls` is offered, not
	 * `urls`: a named `https://` host in a dotenv breaks exactly the tooling this
	 * file exists for. As everywhere else, a key absent from the file is not
	 * added and a value that is not buncargo's to own is not touched.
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

/**
 * {@link HostsOptions} with its keys widened to `string`.
 *
 * Runtime consumers take this: a `HostsOptions<TServices>` from a typed
 * config is assignable to it, while a generic `HostsOptions<…>` is not
 * assignable to another instantiation of itself.
 */
export type HostsOptionsLike = {
	tld?: string;
	services?: readonly string[] | true;
};

/** One named hostname mapped to a local listen port. */
export interface NamedHost {
	kind: "app" | "service";
	name: string;
	hostname: string;
	/**
	 * The same hostname without the worktree label, so every checkout of a
	 * project agrees on one name.
	 *
	 * Equal to `hostname` outside a worktree. Certificate coverage is derived
	 * from this rather than from `hostname`: a wildcard built per worktree
	 * would be a new name on every checkout, which is the remint this exists
	 * to avoid.
	 */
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
	 * How the names are served: `loopback` is `https://*.<tld>` through the
	 * hosts daemon, `tailscale` (`BUNCARGO_HOSTS=tailscale`) is each app on
	 * its own HTTPS port of the machine's Tailscale name.
	 */
	mode: "loopback" | "tailscale";
	/**
	 * In `tailscale` mode, the URL of each app Tailscale is serving, by app.
	 * Apps missing here keep their plain URL.
	 */
	tailscaleUrls: Record<string, string>;
	/** Configuration warnings about `options.hosts` (e.g. non-browsable services listed). */
	warnings?: readonly string[];
}

/** What `setNamedHostsActive` switches `urls` to, besides on or off. */
export interface NamedHostsActivation {
	/** The loopback daemon's CA, for `NODE_EXTRA_CA_CERTS`. */
	caPath?: string;
	/**
	 * Loopback mode: the plan's hostnames that are served. The others keep
	 * their plain URL. Every hostname of the plan when absent.
	 */
	hostnames?: readonly string[];
	/** Tailscale mode: the URL of each served app. */
	tailscaleUrls?: Record<string, string>;
}

/**
 * One entry of {@link DevOptions.envFiles}: a dotenv path relative to the
 * root, or that path marked optional.
 */
export type EnvInputFile = string | { path: string; optional?: boolean };

/**
 * One entry of {@link DevOptions.checkoutFiles}: a path relative to the
 * checkout root, or that path with options.
 */
export type CheckoutFile =
	| string
	| {
			path: string;
			/** Copied in when neither this checkout nor the file store has the file, e.g. `.env.example`. */
			template?: string;
			/** Kept on this machine only: never exported or synced to another. */
			machine?: boolean;
	  };

/**
 * Env values a config may declare or compute.
 *
 * `undefined` is allowed so `process.env.X` and optional public URLs can be
 * passed straight through; those entries are dropped when the environment is
 * built rather than stringified into the literal `"undefined"`.
 */
export type EnvValues = Record<string, string | number | undefined>;

/**
 * Third argument to {@link EnvVarsBuilder}: identity, LAN IP, public URLs, and
 * live cross-repo links.
 */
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

/**
 * Environment variable builder function.
 *
 * `TEnv` is the overlay object the callback returns. Leave it at the
 * {@link EnvValues} default for an open record; a narrowly inferred return
 * (the usual `defineDevConfig({ env: () => ({ VITE_PORT }) })` case) is what
 * {@link OverlayEnvVarNames} and `getEnvVar` read as extra keys.
 */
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

/**
 * Keys declared by a narrowly inferred `env` overlay.
 *
 * A wide {@link EnvValues} (`Record<string, …>`) contributes nothing: otherwise
 * every string would become a legal `getEnvVar` name.
 */
export type OverlayEnvVarNames<TEnv> = ConcreteStringKeys<TEnv>;

/**
 * Local deny-by-default outbound HTTP/HTTPS/gRPC proxy for a run.
 *
 * When enabled, buncargo binds a loopback proxy on an ephemeral port and
 * injects `HTTP_PROXY`, `HTTPS_PROXY`, `grpc_proxy`, `NO_PROXY` (covering
 * loopback and named `.localhost` hosts), and `NODE_USE_ENV_PROXY=1` into
 * covered apps so dev credentials cannot accidentally reach external APIs.
 */
export interface EgressGuardConfig {
	/** Enable the egress proxy. Default: `true` when this object is provided. */
	enabled?: boolean;
	/**
	 * External hosts allowed through the proxy: exact hostnames
	 * (`"app.unleash-hosted.com"`), `host:port`, or leading wildcards
	 * (`"*.unleash-hosted.com"`). Loopback and `*.localhost` are always allowed.
	 */
	allow?: readonly string[];
	/**
	 * Env or secret keys holding URLs whose hosts are let through, for a host
	 * known only once secrets load (`["UNLEASH_SERVER_API_URL"]`). Read from
	 * each guarded process's final environment when it starts: an app's own
	 * secrets, `envVars` and exported shell values. The hosts are added to the
	 * run's allowlist, as exact hostnames on any port; a key that is unset or
	 * holds no URL is reported and lets nothing through.
	 */
	allowHostsOf?: readonly string[];
	/**
	 * `"block"` (default) rejects non-allowlisted outbound requests with HTTP 403
	 * and logs a warning. `"warn"` logs them and forwards them.
	 */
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
	 * Cross-repo links to other buncargo projects' live runs.
	 * Live endpoints and exported non-secret env vars are read from
	 * `ctx.links.<alias>` in `env`, `apps.<name>.envVars`, hooks and generated
	 * files. Pin a specific worktree checkout with `buncargo links pin`.
	 */
	links?: TLinks;
	/**
	 * Non-secret shared env var names to publish to linked checkouts via
	 * `~/.buncargo/runs.json` (`ctx.links.<alias>.env`). Integrations such as
	 * `buncargo/firebase` add their emulator host and project variables
	 * automatically. Never list Infisical secrets or credentials here.
	 */
	exportEnv?: readonly string[];
	/**
	 * Shared env overlay merged on top of computed ports/urls for every process.
	 * Use this for values that belong to the whole stack (rewritten WEB_URL,
	 * VITE_* aliases, SMTP_HOST). App-only values stay on `apps.<name>.envVars`.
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
	/**
	 * Deny-by-default local egress proxy for blocking unintended outbound HTTP,
	 * HTTPS and gRPC calls while running with dev credentials (overridable per
	 * profile).
	 */
	egressGuard?: EgressGuardOption;
	/**
	 * Variables removed from every process buncargo starts for the project:
	 * apps, tasks, `exec`, migrations and the seed. For tools that change
	 * behaviour when they detect an agent's shell, e.g.
	 * `["CLAUDECODE", "CODEX_SANDBOX"]`.
	 *
	 * A tool run through `exec` loses its own agent detection with them. The
	 * Prisma CLI that `buncargo prisma` runs keeps them: they are what Prisma
	 * reads before a destructive Migrate action.
	 */
	unsetEnv?: readonly string[];
	/**
	 * Which Node runs the project's processes. Default: the `node` first on
	 * `PATH`.
	 *
	 * `"project"`: the Node the checkout asks for in `.nvmrc` (else
	 * `.node-version`: `22`, `v22`, `22.21`, `22.21.0`, `lts/*`,
	 * `lts/<codename>`, `node`). buncargo picks the newest matching install
	 * under nvm, fnm, Volta, mise or asdf and puts its `bin` first on `PATH`
	 * for the apps (the Firebase CLI and its function workers too), tasks,
	 * `exec`, migrations and the seed. With no match it warns, names the
	 * install command, and leaves `PATH` as it is.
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
	 * before the config is validated. With `defineDevConfig`, the
	 * apps and services they add can be named wherever the config's own can.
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
	 * Named profiles for `buncargo dev --profile=<name>` (app selection, env,
	 * secrets, tasks, integration and link overrides). A profile
	 * named `default` is what a bare `buncargo dev` runs; a named one replaces
	 * it.
	 */
	profiles?: Record<
		string,
		ProfileConfig<Extract<keyof TApps, string>, TServices, TApps, TLinks>
	>;
}

/**
 * A {@link DevConfig} whose app definitions are constrained to the config's own
 * service and app keys. This is what {@link DevConfig} looks like once written
 * in a `dev.config.ts`, and the exact type `defineDevConfig` accepts and returns.
 */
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

/**
 * {@link DevOptions} with its app/service key positions widened to `string`.
 *
 * `keyof T` inverts variance, so `DevOptions<{ api: … }>` is not assignable to
 * `DevOptions<Record<string, …>>`. Widening the keys is what restores it.
 */
export type AnyDevOptions = Omit<DevOptions, "primaryApp" | "hosts"> & {
	primaryApp?: string;
	hosts?: boolean | HostsOptionsLike;
};

/**
 * {@link PrismaConfig} with its service/env-name positions widened to
 * `string`, and `generateCheck`'s context erased.
 */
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
 * Any dev config, with service/app keys unknown.
 *
 * Use this where a config is loaded at runtime and its shape cannot be known
 * statically. Prefer a concrete `typeof myConfig` wherever it is available.
 *
 * `env`, `hooks` and `seed.check` receive the config's *own* computed ports and
 * urls, so they are declared here with placeholder `never[]` parameters. That is
 * what makes every concrete config assignable to this type, and it is why this
 * is a read-only view: reading `config.seed?.command` is fine, calling
 * `config.env(...)` through it is not.
 */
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
	/**
	 * Declared so {@link DevEnvironmentFor} can recover the overlay type. The
	 * parameters are `never[]` because any concrete builder must stay assignable
	 * to this shape, and function parameters are contravariant.
	 */
	env?: (...args: never[]) => EnvValues;
};

/**
 * Constraint for generics that accept "some concrete config type", either a
 * plain object or a factory `(ctx) => defineDevConfig({ ... })`.
 *
 * Pins down only the parts that are invariant across configs, so any config
 * meets it; {@link DevEnvironmentFor} recovers the rest of the type by
 * inference.
 */
export type DevConfigLike =
	DevConfigObjectLike | ((ctx: DevConfigContext) => DevConfigObjectLike);
