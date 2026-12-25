import type { BUILT_IN_SERVICE_ENV_VARS } from "../core/service-presets";
import type { EnvValues } from "./config";

/** A custom health check. */
export type HealthCheckFn = (
	port: number,
	signal?: AbortSignal,
) => Promise<boolean>;

/** Built-in health checks. */
export type BuiltInHealthCheck = "pg_isready" | "redis-cli" | "http" | "tcp";

/** What a `urlTemplate` function receives. */
export interface UrlBuilderContext {
	port: number;
	secondaryPort?: number;
	host: string;
	localIp: string;
}

/** Builds a service's connection URL from its ports and host. */
export type UrlBuilderFn = (ctx: UrlBuilderContext) => string;

/** A YAML-safe value in a Compose object. */
export type DockerComposeNode =
	| string
	| number
	| boolean
	| null
	| DockerComposeNode[]
	| { [key: string]: DockerComposeNode | undefined };

/** What a service-derived env var holds. */
export type ServiceEnvValueSource = "url" | "port" | "secondaryPort";

/** The env vars a service declares, by name. */
export type ServiceEnvVarMap = Record<string, ServiceEnvValueSource>;

type BuiltInEnvVars = typeof BUILT_IN_SERVICE_ENV_VARS;

/** The env vars each built-in preset derives. */
export interface BuiltInServiceEnvVarMap extends BuiltInEnvVars {}

/** Built-in Docker service presets. */
export type DockerPresetName = keyof BuiltInServiceEnvVarMap;

/** A Compose `healthcheck` object. */
export interface DockerComposeHealthcheckRaw {
	test?: string[] | string;
	interval?: string;
	timeout?: string;
	retries?: number;
	start_period?: string;
	/**
	 * Time between probes until the first one passes, within `start_period`,
	 * which Compose requires beside it.
	 */
	start_interval?: string;
	disable?: boolean;
	[composeKey: string]: DockerComposeNode | undefined;
}

/** A raw Compose service (the escape hatch); any Compose key is accepted. */
export interface DockerComposeServiceRaw {
	/** Never set: without it the index signature would keep `docker.kind === "preset"` from narrowing. */
	kind?: never;
	image?: string;
	container_name?: string;
	ports?: string[];
	volumes?: string[];
	environment?: Record<string, string | number | boolean>;
	command?: string | string[];
	entrypoint?: string | string[];
	depends_on?: string[] | Record<string, DockerComposeNode>;
	healthcheck?: DockerComposeHealthcheckRaw;
	ulimits?: Record<string, number | { soft: number; hard: number }>;
	restart?: string;
	working_dir?: string;
	[composeKey: string]: DockerComposeNode | undefined;
}

/** A Compose volume object. */
export interface DockerComposeVolumeRaw {
	driver?: string;
	driver_opts?: Record<string, string | number | boolean>;
	[composeKey: string]: DockerComposeNode | undefined;
}

/** The generated Compose model that both container runtimes run. */
export type ComposeDocument = {
	name?: string;
	services: Record<string, DockerComposeServiceRaw>;
	volumes?: Record<string, DockerComposeVolumeRaw>;
};

/** Identity stamped onto every generated service as buncargo labels. */
export interface ComposeIdentity {
	projectName: string;
	root: string;
	worktree?: string | null;
}

/** A preset service, as the `service.<preset>()` helpers return it. */
export interface DockerPresetServiceDefinition {
	kind: "preset";
	preset: DockerPresetName;
	service?: DockerComposeServiceRaw;
}

/** A service's `docker`: a preset helper's result, or a raw Compose object. Narrow with `docker.kind === "preset"`. */
export type DockerServiceDefinition =
	DockerComposeServiceRaw | DockerPresetServiceDefinition;

/** One buncargo-labeled container, as either runtime reports it. */
export interface BuncargoContainer {
	id: string;
	name: string;
	/** The runtime's own word for the state (`running`, `exited`, `paused`): decide from this, never from `status`. */
	state: string;
	/** The runtime's human-readable status line, for display only. */
	status: string;
	ports: string;
	project: string;
	root: string;
	worktree: string;
	service: string;
	/** Which runtime reported it; set so `stop-all` can stop each with its own. */
	runtime?: ContainerRuntimeName;
}

/**
 * A volume a runtime is holding. Buncargo adds no labels of its own to one:
 * Compose would see a changed definition and prompt to recreate the volume,
 * which hangs a non-interactive run and offers to destroy a database.
 */
export interface BuncargoVolume {
	name: string;
	/** Compose project, where the runtime records one. */
	project?: string;
	runtime: ContainerRuntimeName;
}

/** A container holding a host port, as far as a runtime can tell. */
export interface PortContainerOwner {
	id: string;
	name: string;
	composeProject?: string;
	/**
	 * The checkout that created it, from the `buncargo.root` label; absent on
	 * containers buncargo did not create. Compose's `working_dir` label is no
	 * proof: any stack run from the checkout carries it.
	 */
	root?: string;
	/** Which backend reported it, when it is not the runtime this project selected. */
	runtime?: ContainerRuntimeName;
}

/** Container runtime backend: Docker Compose, or Apple `container` (macOS on Apple silicon only). */
export type ContainerRuntimeName = "docker" | "apple";

/** `"auto"` picks Apple `container` when it is installed, and Docker otherwise. */
export type ContainerRuntimeSelection = ContainerRuntimeName | "auto";

/** Compose generation and container runtime options (`docker`). */
export interface DockerComposeGenerationOptions {
	/** Path to generated compose file relative to root. Default: '.buncargo/docker-compose.generated.yml' */
	generatedFile?: string;
	/** Write strategy for generated compose file. Default: 'always' */
	writeStrategy?: "always" | "if-missing";
	/** Extra top-level named volumes */
	volumes?: Record<string, DockerComposeVolumeRaw>;
	/** Auto-start Docker if the daemon is down. Default: true (skipped in CI) */
	autoStart?: boolean;
	/** Container runtime backend. Default: 'docker' */
	runtime?: ContainerRuntimeSelection;
	/** Absolute path to the runtime binary, overriding the PATH lookup */
	binary?: string;
	/**
	 * Shell command that starts a Docker daemon buncargo cannot start itself,
	 * such as the plain Linux engine. Run when the daemon is down and auto-start
	 * applies.
	 */
	startCommand?: string;
}

/** Anonymous access policy applied to a MinIO bucket created by buncargo. */
export type MinioBucketPolicy = "none" | "download" | "upload" | "public";

/** Bucket to ensure exists when MinIO starts: a name, or name plus policy. */
export type MinioBucketConfig =
	| string
	| {
			name: string;
			policy?: MinioBucketPolicy;
	  };

/** Normalized bucket entry carried on a resolved service. */
export interface ResolvedMinioBucket {
	name: string;
	policy?: MinioBucketPolicy;
}

/** A service's config (e.g. postgres, redis). */
export interface ServiceConfigBase<
	TEnv extends ServiceEnvVarMap = ServiceEnvVarMap,
	TStatic extends EnvValues = EnvValues,
> {
	/** Base host port; omit for a container with no published endpoint. */
	port?: number;
	/** Eligible for a public tunnel with `dev --expose`. */
	expose?: boolean;
	/** Protocol for recipient sharing; apps default to HTTP, presets infer it, custom services default to TCP. */
	exposeProtocol?: "http" | "tcp";
	/**
	 * Whether it serves a web page, and so gets a named `.localhost` host.
	 * Default: true with `exposeProtocol: "http"`, and for HTTP presets without
	 * credentials or a `urlTemplate`.
	 */
	browsable?: boolean;
	/** Optional secondary port (e.g., ClickHouse native protocol) */
	secondaryPort?: number;
	/** Host address its ports are published on. Default: `"127.0.0.1"`; `"0.0.0.0"` lets other machines reach it. */
	bind?: string;
	/** Health check: built-in name, custom function, or disabled (false) */
	healthCheck?: BuiltInHealthCheck | HealthCheckFn | false;
	/** Timeout for service health polling in milliseconds. Default: 30000 */
	healthTimeout?: number;
	/** URL builder function that returns the connection URL */
	urlTemplate?: UrlBuilderFn;
	/** Docker Compose service name (defaults to the key name) */
	serviceName?: string;

	// Only a preset reads these; a custom container sets its image's environment
	// and `urlTemplate`.

	/** Database name. */
	database?: string;
	/** Username. Default: 'postgres' for postgres, 'default' for clickhouse. */
	user?: string;
	/** Password. Default: 'postgres' for postgres, 'clickhouse' for clickhouse. */
	password?: string;
	/** Query parameters appended to a built-in connection URL (e.g. `{ sslmode: "disable" }`). */
	urlParams?: Readonly<Record<string, string>>;
	/** Explicit env vars this service contributes to the shared env surface */
	env?: TEnv;
	/** Constant values merged into the shared env (e.g. SMTP_HOST, API keys) */
	staticEnv?: TStatic;
	/** Buckets to create idempotently once MinIO is ready (`service.minio({ buckets })`) */
	buckets?: readonly MinioBucketConfig[];
	/** Start after database preparation/seed. Its Compose dependencies must be ready first. */
	afterPreparation?: boolean;
	/** Docker Compose service definition (preset helper or raw escape hatch) */
	docker?: DockerServiceDefinition;
	/** Run by an integration's stack instead of the generated Compose file: buncargo allocates its port, URL and env. */
	external?: ExternalServiceConfig;
}

/** See {@link ServiceConfigBase.external}. */
export interface ExternalServiceConfig {
	/** The stack's key in its integration's `stacks`. */
	stack: string;
	/** What it is, for TablePlus links and the like; it adds no default env. */
	preset?: DockerPresetName;
}

/** Portless containers have no host endpoint. Jobs require an explicit rerun policy. */
export type ServiceConfig<
	TEnv extends ServiceEnvVarMap = ServiceEnvVarMap,
	TStatic extends EnvValues = EnvValues,
> = ServiceConfigBase<TEnv, TStatic> &
	(
		| { kind?: "service"; rerun?: never }
		| {
				kind: "job";
				rerun: "always";
				port?: never;
				secondaryPort?: never;
				healthCheck?: never;
				expose?: never;
				browsable?: never;
				urlTemplate?: never;
		  }
	);

/** A config's services with their keys unknown. */
export type AnyServices = Record<string, ServiceConfig>;
