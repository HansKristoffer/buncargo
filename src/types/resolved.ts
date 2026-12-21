import type { AppConfig, AppOptions } from "./app";
import type { DevConfig, EnvValues } from "./config";
import type { LinkConfig, ResolvedLinkConfig } from "./links";
import type {
	BuiltInHealthCheck,
	DockerComposeServiceRaw,
	DockerPresetName,
	HealthCheckFn,
	ResolvedMinioBucket,
	ServiceConfig,
	ServiceEnvValueSource,
	UrlBuilderFn,
} from "./service";

// What `resolveConfig` turns a validated config's services and apps into:
// one variant per kind, every default filled. Everything that runs a config
// reads these, so a default is decided once and a kind is a union member
// rather than a combination of optional fields.

/** How a resolved app shows it is ready. */
type AppReadiness =
	/**
	 * Its port answers HTTP at `path`. `declared`: the config named the path,
	 * so any status but a 2xx/3xx fails it and a port already held by another
	 * process is asked before it is reused. The default `/` takes any answer.
	 */
	| { kind: "http"; path: string; declared: boolean }
	/** Its output matches `pattern` (`readyWhen`). */
	| { kind: "output"; pattern: RegExp }
	/** A worker: spawned and still alive. */
	| { kind: "alive" }
	/** Nothing to wait for (`healthEndpoint: false`). */
	| { kind: "none" };

/** The fields every resolved app carries as the config declared them. */
type ResolvedAppFields = Omit<
	AppOptions,
	| "devCommand"
	| "healthEndpoint"
	| "healthTimeout"
	| "readyWhen"
	| "expose"
	| "exposeProtocol"
	| "essential"
	| "extraPorts"
	| "ephemeralData"
>;

interface ResolvedAppBase extends ResolvedAppFields {
	/** How long it gets to become ready, in milliseconds. */
	healthTimeout: number;
	/** Whether the run ends when it exits. */
	essential: boolean;
	/** Whether a restart empties its data (`AppConfig.ephemeralData`). */
	ephemeralData: boolean;
}

interface ResolvedEndpoint {
	port: number;
	extraPorts: readonly number[];
	expose: boolean;
	exposeProtocol: "http" | "tcp";
}

/** An app with a port and a dev process. */
interface ResolvedServerApp extends ResolvedAppBase, ResolvedEndpoint {
	kind: "server";
	devCommand: string;
	readiness: Exclude<AppReadiness, { kind: "alive" }>;
}

/** An app with a dev process and no port. */
interface ResolvedWorkerApp extends ResolvedAppBase {
	kind: "worker";
	port?: undefined;
	extraPorts?: undefined;
	expose: false;
	devCommand: string;
	readiness: Extract<AppReadiness, { kind: "output" | "alive" }>;
}

/**
 * An app whose port buncargo reserves (and tunnels) without starting
 * anything in dev: `devCommand: false`. Its readiness applies to a
 * production build's `prodCommand`.
 */
interface ResolvedPortOnlyApp extends ResolvedAppBase, ResolvedEndpoint {
	kind: "portOnly";
	devCommand: false;
	readiness: Exclude<AppReadiness, { kind: "alive" }>;
}

export type ResolvedApp =
	ResolvedServerApp | ResolvedWorkerApp | ResolvedPortOnlyApp;

/** A preset's user, password and database, defaults filled. */
export interface ServiceCredentials {
	user: string;
	password: string;
	database: string;
}

/** Where a container's Compose service comes from. */
export type ResolvedDocker =
	| {
			kind: "preset";
			preset: DockerPresetName;
			/** Raw Compose fields merged over the preset's. */
			override?: DockerComposeServiceRaw;
	  }
	| { kind: "raw"; service: DockerComposeServiceRaw };

interface ResolvedServiceBase {
	/** The Compose service name: `serviceName`, else the key. */
	serviceName: string;
	/** The built-in preset it is; undefined for a custom container. */
	preset: DockerPresetName | undefined;
	/** The env vars it derives, the preset's and its own `env`, by name. */
	env: Readonly<Record<string, ServiceEnvValueSource>>;
	staticEnv?: EnvValues;
	/** Buckets created idempotently once MinIO is ready. */
	buckets?: readonly ResolvedMinioBucket[];
}

interface ResolvedServiceEndpoint {
	port: number;
	secondaryPort?: number;
	/** The host address its ports are published on. */
	bind: string;
	expose: boolean;
	exposeProtocol: "http" | "tcp";
	healthCheck: BuiltInHealthCheck | HealthCheckFn | false;
	/** How long it gets to become healthy, in milliseconds. */
	healthTimeout: number;
	/** Its connection URL on a port and host. */
	url: UrlBuilderFn;
	/** Set for presets whose URL carries credentials. */
	credentials?: ServiceCredentials;
	/**
	 * A page a browser can open: HTTP, with no custom `urlTemplate` and no
	 * credentials in its URL. Only these get a named host and an `↗`.
	 */
	browsable: boolean;
}

/** A container this config's Compose file runs, with a host port. */
interface ResolvedContainerService
	extends ResolvedServiceBase, ResolvedServiceEndpoint {
	kind: "container";
	docker: ResolvedDocker;
	afterPreparation: boolean;
}

/** A container with no host endpoint: ready when its process is up. */
interface ResolvedPortlessService extends ResolvedServiceBase {
	kind: "portless";
	port?: undefined;
	secondaryPort?: undefined;
	expose: false;
	healthCheck: false;
	healthTimeout: number;
	credentials?: ServiceCredentials;
	docker: ResolvedDocker;
	afterPreparation: boolean;
}

/** A container run to completion on every start. */
interface ResolvedJobService extends ResolvedServiceBase {
	kind: "job";
	port?: undefined;
	secondaryPort?: undefined;
	expose: false;
	healthCheck: false;
	healthTimeout: number;
	credentials?: ServiceCredentials;
	docker: ResolvedDocker;
	afterPreparation: boolean;
}

/** Run by an integration's stack; buncargo only allocates its port. */
interface ResolvedExternalService
	extends ResolvedServiceBase, ResolvedServiceEndpoint {
	kind: "external";
	/** The stack's key in its integration's `stacks`. */
	stack: string;
	afterPreparation: false;
}

export type ResolvedService =
	| ResolvedContainerService
	| ResolvedPortlessService
	| ResolvedJobService
	| ResolvedExternalService;

/** A service the generated Compose file runs. */
export type ResolvedComposeService = Exclude<
	ResolvedService,
	ResolvedExternalService
>;

/** A config's services, resolved, keyed as declared. */
export type ResolvedServices<TServices = Record<string, unknown>> = {
	[K in keyof TServices]: ResolvedService;
};

/** A config's apps, resolved, keyed as declared. */
export type ResolvedApps<TApps = Record<string, unknown>> = {
	[K in keyof TApps]: ResolvedApp;
};

/** Normalized egress guard settings on a resolved config, present only when enabled. */
export interface ResolvedEgressGuardConfig {
	readonly enabled: true;
	readonly allow: readonly string[];
	/** Keys whose URL hosts are allowed per guarded process, once its env is final. */
	readonly allowHostsOf: readonly string[];
	readonly mode: "block" | "warn";
	readonly apps?: readonly string[];
}

/**
 * A config with its integrations applied, validated, and its services and
 * apps resolved: what a dev environment holds. `TServices` and `TApps` stay
 * the declared ones, for the computed key types.
 */
export type ResolvedDevConfig<
	TServices extends Record<string, ServiceConfig> = Record<
		string,
		ServiceConfig
	>,
	TApps extends Record<string, AppConfig> = Record<string, AppConfig>,
	TEnv extends EnvValues = EnvValues,
	TLinks extends Record<string, LinkConfig> = Record<string, LinkConfig>,
> = Omit<
	DevConfig<TServices, TApps, TEnv, TLinks>,
	"services" | "apps" | "links" | "egressGuard"
> & {
	services: ResolvedServices<TServices>;
	apps: ResolvedApps<TApps>;
	links?: Readonly<Record<string, ResolvedLinkConfig>>;
	egressGuard?: ResolvedEgressGuardConfig;
	/** Set when the active profile restricts the config to a subset of apps (expanded with dependencies). */
	activeApps?: ReadonlySet<string>;
	requireLocalHttps?: boolean;
};
