import type {
	AppConfig,
	BuncargoIntegration,
	ComputedPorts,
	ComputedUrls,
	DevConfigContext,
	DevConfigFactory,
	DevConfigInput,
	EnvValues,
	EnvVarsContext,
	IntegrationAdds,
	IntegrationAppKeys,
	IntegrationOptions,
	IntegrationServiceKeys,
	LinkConfig,
	MigrationConfig,
	ProfileConfig,
	SeedConfig,
	ServiceConfig,
	TaskConfig,
	TypedAppDefinitions,
} from "../types";

type AnyIntegrations = readonly BuncargoIntegration<IntegrationAdds>[];

/**
 * `apps`, `env`'s return, the `integrations` tuple and `links` are the
 * inference sources. Everything else that consumes their keys is `NoInfer`,
 * so it is typed after inference and cannot drag `TApps` or `TLinks` back to
 * their defaults. Positions that only name keys also accept the keys the
 * integrations add.
 */
type DefineDevConfigArg<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
	TEnv extends EnvValues,
	TIntegrations extends AnyIntegrations,
	TLinks extends Record<string, LinkConfig>,
	TServiceKey extends string = Extract<keyof TServices, string>,
	TAppKey extends string = Extract<keyof TApps, string>,
	TAddedServices extends string = IntegrationServiceKeys<TIntegrations>,
	TAddedApps extends string = IntegrationAppKeys<TIntegrations>,
> = Omit<
	DevConfigInput<TServices, TApps, TEnv, TLinks>,
	| "apps"
	| "links"
	| "env"
	| "hooks"
	| "migrations"
	| "seed"
	| "options"
	| "tasks"
	| "profiles"
	| "integrations"
> & {
	// The mapped type over `keyof TApps` is what keeps an optional `apps` an
	// inference site: a plain `TApps & NoInfer<…>` loses it as soon as an app
	// has an `envVars` callback, and `TApps` falls back to its default.
	apps?: TApps & {
		[K in keyof TApps]: NoInfer<
			TypedAppDefinitions<TServices, TApps, TAddedServices, TAddedApps, TLinks>
		>[K];
	};
	links?: TLinks;
	env?: (
		ports: NoInfer<ComputedPorts<TServices, TApps>>,
		urls: NoInfer<ComputedUrls<TServices, TApps>>,
		ctx: NoInfer<EnvVarsContext<TServices, TApps, TLinks>>,
	) => TEnv;
	integrations?: TIntegrations;
	hooks?: NoInfer<DevConfigInput<TServices, TApps, TEnv, TLinks>["hooks"]>;
	migrations?: NoInfer<MigrationConfig<TServices, TApps>[]>;
	seed?: NoInfer<SeedConfig<TServices, TApps, TAddedServices, TAddedApps>>;
	options?: NoInfer<DevConfigInput<TServices, TApps, TEnv, TLinks>["options"]>;
	tasks?: NoInfer<
		Record<
			string,
			TaskConfig<TServiceKey | TAddedServices, TAppKey | TAddedApps>
		>
	>;
	profiles?: NoInfer<
		Record<
			string,
			ProfileConfig<
				TAppKey | TAddedApps,
				TServices,
				TApps,
				TLinks,
				TServiceKey | TAddedServices,
				IntegrationOptions<TIntegrations>
			>
		>
	>;
};

/**
 * Define a typed dev config.
 *
 * Never pass explicit type arguments: every parameter is inferred, and a
 * partial list is a compile error. To name the resulting type, use
 * `ReturnType<typeof createMyDevConfig>`.
 */
export function defineDevConfig<
	const TServices extends Record<string, ServiceConfig>,
	const TEnv extends EnvValues,
	const TIntegrations extends AnyIntegrations,
	const TApps extends Record<string, AppConfig> = Record<never, never>,
	const TLinks extends Record<string, LinkConfig> = Record<never, never>,
	// Single-signature union (not overloads) keeps `tsc` elaborating property
	// errors on the inner field instead of the call site. `TFactory` is only
	// inferred when `config` is callable, so object literals stay `never`.
	TFactory extends string = never,
>(
	config:
		| DefineDevConfigArg<TServices, TApps, TEnv, TIntegrations, TLinks>
		| ((ctx: DevConfigContext) => DefineDevConfigArg<
				TServices,
				TApps,
				TEnv,
				TIntegrations,
				TLinks
		  > & {
				readonly projectPrefix: TFactory;
		  }),
): [TFactory] extends [never]
	? DevConfigInput<TServices, TApps, TEnv, TLinks>
	: DevConfigFactory<TServices, TApps, TEnv, TLinks> {
	// The integrations' names are checked here and not carried into the
	// result: the config's own app and service keys are what its type keeps.
	return config as [TFactory] extends [never]
		? DevConfigInput<TServices, TApps, TEnv, TLinks>
		: DevConfigFactory<TServices, TApps, TEnv, TLinks>;
}
