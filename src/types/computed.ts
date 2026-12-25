import type { AppConfig, DeclaredAppEnvVars, DeclaredStaticEnv } from "./app";
import type { EnvValues, OverlayEnvVarNames } from "./config";
import type { BuiltInServiceEnvVarMap, ServiceConfig } from "./service";
import type { ConcreteStringKeys } from "./type-utils";

/** `<service>Secondary` ports, for the services that declare a `secondaryPort`. */
type ServicesWithSecondaryPort<
	TServices extends Record<string, ServiceConfig>,
> = {
	[
		K in keyof TServices as TServices[K] extends { secondaryPort: number }
			? `${K & string}Secondary`
			: never
	]: number;
};

/** Keep endpoint members only when a service declares a host port. */
type WithServicePort<TService, TValue> = "port" extends keyof TService
	? TService["port"] extends undefined
		? never
		: TValue
	: never;

/** Keep unresolved app keys during inference; exclude resolved workers. */
type ForServerApp<TApp, TValue> = [TApp] extends [never]
	? TValue
	: [TApp] extends [{ kind: "worker" }]
		? never
		: TValue;

/** Ports for every service and app, by name. */
// Not filtered through `ConcreteStringKeys`: while `TApps` is being inferred it
// is an open record, and dropping that would leave the `envVars` callbacks
// inside `apps` with no `ports.<app>`.
export type ComputedPorts<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
> = {
	[K in keyof TServices as WithServicePort<TServices[K], K>]: number;
} & {
	[K in keyof TApps as ForServerApp<TApps[K], K>]: number;
} & ServicesWithSecondaryPort<TServices>;

/** URLs for every service and app, plus a `<app>Local` LAN URL per app. */
export type ComputedUrls<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
> = ComputedLoopbackUrls<TServices, TApps> & {
	[K in keyof TApps as ForServerApp<TApps[K], `${K & string}Local`>]: string;
};

/**
 * `http://localhost:<port>` URLs for every service and app, for clients that do
 * not trust the local CA of the named `https://` hosts: Playwright, the Stripe
 * CLI, GUI database clients.
 */
export type ComputedLoopbackUrls<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
> = {
	[K in keyof TServices as WithServicePort<TServices[K], K>]: string;
} & {
	[K in keyof TApps as ForServerApp<TApps[K], K>]: string;
};

// `expose: true` matches; `false` and an omitted `expose` do not. While a config
// is still being inferred its `expose` is `boolean | undefined`, which matches.
type IsExposed<T> = "expose" extends keyof T
	? true extends T["expose"]
		? true
		: false
	: false;

/** Keys of services and apps with `expose: true`, the only ones that get a public URL. */
export type ExposedKeys<TServices extends object, TApps extends object> =
	| {
			[K in keyof TServices]: IsExposed<TServices[K]> extends true ? K : never;
	  }[keyof TServices]
	| {
			[K in keyof TApps]: IsExposed<TApps[K]> extends true ? K : never;
	  }[keyof TApps];

/** Public tunnel URLs of the exposed services/apps; unset while no tunnel is open. */
export type ComputedPublicUrls<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
> = Partial<{
	[K in ExposedKeys<TServices, TApps>]: string;
}>;

type ExplicitServiceEnvVarNames<TService extends ServiceConfig> =
	TService extends ServiceConfig
		? ConcreteStringKeys<NonNullable<TService["env"]>>
		: never;

/** The preset a service is, as `resolveService` reads it: its `docker`'s, or with no `docker` the one its key names. */
type ServicePreset<TKey extends string, TService> = TService extends {
	docker: { kind: "preset"; preset: infer TPreset };
}
	? TPreset
	: TService extends { docker: object } | { external: object }
		? never
		: TKey;

type PresetEnvVarNames<TKey extends string, TService> =
	ServicePreset<TKey, TService> extends infer TPreset
		? TPreset extends keyof BuiltInServiceEnvVarMap
			? Extract<keyof BuiltInServiceEnvVarMap[TPreset], string>
			: never
		: never;

export type ServiceEnvVarNames<
	TServices extends Record<string, ServiceConfig>,
> = {
	[K in keyof TServices]:
		| ExplicitServiceEnvVarNames<TServices[K]>
		| WithServicePort<
				TServices[K],
				PresetEnvVarNames<Extract<K, string>, TServices[K]>
		  >
		| OverlayEnvVarNames<DeclaredStaticEnv<TServices[K]>>;
}[keyof TServices];

/** `envName` in `core/ports.ts`, at the type level: `my-db` is `MY_DB`. */
type EnvNameOf<K extends string> = Uppercase<
	K extends `${infer Head}-${infer Tail}` ? `${Head}_${EnvNameOf<Tail>}` : K
>;

export type SharedEnvVarNames<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
> =
	| "COMPOSE_PROJECT_NAME"
	| "NODE_ENV"
	| HostOnlyEnvVarNames
	| `${EnvNameOf<Extract<keyof ComputedPorts<TServices, TApps>, string>>}_PORT`
	| `${EnvNameOf<Extract<keyof ComputedUrls<TServices, TApps>, string>>}_URL`
	| `${EnvNameOf<
			Extract<keyof ComputedLoopbackUrls<TServices, TApps>, string>
	  >}_LOOPBACK_URL`
	| `${EnvNameOf<Extract<ExposedKeys<TServices, TApps>, string>>}_PUBLIC_URL`;

/** The `env` names apps' `captures` export, once a value is captured. */
type CaptureEnvVarNames<TApps> = {
	[K in keyof TApps]: TApps[K] extends { captures?: infer TCaptures }
		? {
				[C in keyof TCaptures]: TCaptures[C] extends { env?: infer TName }
					? string extends TName
						? never
						: Extract<TName, string>
					: never;
			}[keyof TCaptures]
		: never;
}[keyof TApps];

/**
 * Names in the shared environment only some of the time: under named hosts,
 * once a capture has a value, or in a checkout with a workspace id.
 */
type OptionalEnvVarNames<TApps> =
	HostOnlyEnvVarNames | CaptureEnvVarNames<TApps> | "BUNCARGO_WORKSPACE_ID";

export type ConfigEnvVarNames<
	TServices extends Record<string, ServiceConfig>,
	TApps extends object,
	TEnv = EnvValues,
> =
	| OptionalEnvVarNames<TApps>
	| SharedEnvVarNames<
			TServices,
			[TApps] extends [Record<string, AppConfig>]
				? TApps
				: Record<string, never>
	  >
	| ServiceEnvVarNames<TServices>
	| OverlayEnvVarNames<TEnv>;

/**
 * Value `getEnvVar` returns for `name`. Overlay keys keep the type the `env`
 * callback declared; computed / service names stay `string | number`.
 */
export type GetEnvVarValue<
	TEnv,
	TName extends string,
> = TName extends keyof TEnv ? TEnv[TName] : string | number | undefined;

/**
 * Env names that only exist while named hosts are active, so they cannot be
 * guaranteed present in a built environment.
 */
export type HostOnlyEnvVarNames =
	"NODE_EXTRA_CA_CERTS" | "__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS";

/** A built shared environment: every computed name, plus whatever `config.env` declared. An unknown name is a type error. */
export type ComputedEnvVars<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
	TEnv = EnvValues,
> = Record<
	Exclude<
		ConfigEnvVarNames<TServices, TApps, TEnv>,
		OptionalEnvVarNames<TApps>
	>,
	string
> &
	Partial<Record<OptionalEnvVarNames<TApps>, string>>;

/**
 * Env names the spawner injects into an app process only while named hosts are
 * active, so they cannot be guaranteed present.
 */
export type AppHostOnlyEnvVarNames = "BUNCARGO_APP_HOSTNAME";

/**
 * The environment one app's own process receives: the shared surface, that
 * app's `staticEnv` and `envVars` keys, and what the spawner injects
 * (`BUNCARGO_APP_NAME`, the `ASTRO_*_BACKGROUND` flags, and `PORT`/`HOST` for
 * an app that is not a worker).
 */
export type AppEnvVars<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
	TEnv extends EnvValues,
	TName extends keyof TApps,
> = ComputedEnvVars<TServices, TApps, TEnv> &
	Record<
		| OverlayEnvVarNames<DeclaredStaticEnv<TApps[TName]>>
		| OverlayEnvVarNames<DeclaredAppEnvVars<TApps[TName]>>
		| (TApps[TName] extends { kind: "worker" } ? never : "PORT" | "HOST")
		| "BUNCARGO_APP_NAME"
		| "ASTRO_DEV_BACKGROUND"
		| "ASTRO_PREVIEW_BACKGROUND",
		string
	> &
	Partial<
		Record<AppHostOnlyEnvVarNames | "EXPO_PUBLIC_BUNCARGO_WORKSPACE_ID", string>
	>;
