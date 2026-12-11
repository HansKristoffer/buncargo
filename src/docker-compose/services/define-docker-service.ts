import type {
	BuiltInHealthCheck,
	ContainerRuntimeName,
	DockerComposeHealthcheckRaw,
	DockerComposeServiceRaw,
	DockerPresetName,
	DockerPresetServiceDefinition,
	ResolvedComposeService,
	ServiceConfig,
	ServiceCredentials,
	UrlBuilderContext,
} from "../../types";
import {
	type ContainerPorts,
	getDefaultPortBindings,
	resolveHealthcheck,
} from "./shared";

interface DockerServiceFactoryInput {
	serviceKey: string;
	config: ResolvedComposeService;
	/**
	 * The resolved backend that will run this service.
	 *
	 * Only for the few places the two runtimes genuinely differ; a preset that
	 * branches on this for anything cosmetic makes the generated model harder
	 * to reason about than the difference is worth.
	 */
	runtime?: ContainerRuntimeName;
}

interface DockerServiceFactoryOutput {
	service: DockerComposeServiceRaw;
	volume?: string;
}

type DockerServiceFactory = (
	input: DockerServiceFactoryInput,
) => DockerServiceFactoryOutput;

/** What a preset's `build` gets on top of the factory input, from its defaults. */
interface PresetBuildInput extends DockerServiceFactoryInput {
	/** The service's `ports`, published to its container's own ports. */
	ports: string[];
	/** The Compose healthcheck for the service's `healthCheck`, or none. */
	healthcheck(options?: {
		user?: string;
	}): DockerComposeHealthcheckRaw | undefined;
}

/** Options every built-in preset helper accepts. */
export type PresetServiceSharedOptions = Pick<
	ServiceConfig,
	"serviceName" | "expose" | "browsable" | "bind"
> & {
	/** Base host port, before the project offset is applied */
	port?: number;
	/** Override the preset's health check, or `false` to skip it */
	healthCheck?: BuiltInHealthCheck | false;
	/** Raw Compose fields merged into the generated service */
	docker?: DockerComposeServiceRaw;
};

/** Adds the credentials that presets with a connection URL interpolate into it. */
export type PresetServiceCredentialOptions = PresetServiceSharedOptions &
	Pick<ServiceConfig, "database" | "user" | "password">;

/** Adds the second host port for presets that bind two. */
export type PresetServiceSecondaryPortOptions = PresetServiceSharedOptions & {
	secondaryPort?: number;
};

/**
 * The preset-independent part of a service config, with `env` already narrowed
 * to the preset's own env map. `enhanceServiceConfig` receives this and adds
 * whatever else its preset understands.
 */
type PresetServiceConfigBase<TServiceConfig extends ServiceConfig> = Omit<
	Extract<ServiceConfig, { kind?: "service" }>,
	"env"
> & {
	port: number;
} & Partial<Pick<TServiceConfig, "env">>;

/**
 * `port` and `secondaryPort` are the ports the container listens on, and the
 * default host ports too. `healthCheck` is the effective default: the
 * helper's, and what Compose checks when the service's is a function.
 */
interface DockerServicePresetDefaults extends ContainerPorts {
	healthCheck: BuiltInHealthCheck | false;
}

/** What a preset's connection URL is built from. */
interface PresetUrlContext extends UrlBuilderContext {
	/** Set for presets that declare {@link DefineDockerServiceInput.credentials}. */
	credentials?: ServiceCredentials;
	/** Optional query parameters appended to the generated URL. */
	urlParams?: Readonly<Record<string, string>>;
}

export interface DockerServicePreset<
	TOptions extends PresetServiceSharedOptions = PresetServiceSharedOptions,
	TServiceConfig extends ServiceConfig = ServiceConfig,
> {
	build: DockerServiceFactory;
	toServiceConfig(options?: TOptions): TServiceConfig;
	url(context: PresetUrlContext): string;
	credentials?: ServiceCredentials;
	containerPorts: ContainerPorts;
}

interface DefineDockerServiceInput<
	TOptions extends PresetServiceSharedOptions = PresetServiceSharedOptions,
	TServiceConfig extends ServiceConfig = ServiceConfig,
> {
	preset: DockerPresetName;
	defaults: DockerServicePresetDefaults;
	env?: TServiceConfig["env"];
	/** The connection URL `urls.<key>` and the derived `url` env vars carry. */
	url(context: PresetUrlContext): string;
	/**
	 * The user, password and database the container is created with, unless
	 * the service sets its own. Only for presets whose URL carries them.
	 */
	credentials?: ServiceCredentials;
	build: (input: PresetBuildInput) => DockerServiceFactoryOutput;
	/** Add the fields only this preset understands (credentials, secondary port, ...). */
	enhanceServiceConfig?: (
		base: PresetServiceConfigBase<TServiceConfig>,
		options: TOptions | undefined,
	) => TServiceConfig;
}

/**
 * Define a Docker service preset: one definition drives both Compose
 * generation (`build`) and the typed config helper's defaults
 * (`toServiceConfig`).
 */
export function defineDockerService<
	TOptions extends PresetServiceSharedOptions = PresetServiceSharedOptions,
	TServiceConfig extends ServiceConfig = ServiceConfig,
>(
	input: DefineDockerServiceInput<TOptions, TServiceConfig>,
): DockerServicePreset<TOptions, TServiceConfig> {
	function createPresetDefinition(
		service?: DockerComposeServiceRaw,
	): DockerPresetServiceDefinition {
		return {
			kind: "preset",
			preset: input.preset,
			service,
		};
	}

	function toServiceConfig(options?: TOptions): TServiceConfig {
		const base: PresetServiceConfigBase<TServiceConfig> = {
			port: options?.port ?? input.defaults.port,
			expose: options?.expose,
			browsable: options?.browsable,
			bind: options?.bind,
			healthCheck: options?.healthCheck ?? input.defaults.healthCheck,
			serviceName: options?.serviceName,
			env: input.env,
			docker: createPresetDefinition(options?.docker),
		};

		if (input.enhanceServiceConfig) {
			return input.enhanceServiceConfig(base, options);
		}

		// Without an enhancer the preset contributes nothing beyond the base, so
		// its config type is exactly this shape; TServiceConfig hides that.
		return base as TServiceConfig;
	}

	const { healthCheck, ...containerPorts } = input.defaults;

	return {
		build: (factory) =>
			input.build({
				...factory,
				ports: getDefaultPortBindings(
					factory.serviceKey,
					factory.config,
					containerPorts,
				),
				healthcheck: (options) =>
					resolveHealthcheck(factory.config.healthCheck, healthCheck, {
						internalPort: containerPorts.port,
						...options,
					}),
			}),
		toServiceConfig,
		url: input.url,
		credentials: input.credentials,
		containerPorts,
	};
}
