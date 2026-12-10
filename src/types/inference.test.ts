import { describe, expect, it } from "bun:test";
import { defineDevConfig } from "../config/define-config";
import { mergeConfigs } from "../config/merge-configs";
import { getEnvVar } from "../core/utils";
import { service } from "../docker-compose/services";
import { createDevEnvironment } from "../environment";
import { firebase } from "../firebase";
import { shopify } from "../shopify";
import { supabase } from "../supabase";
import type {
	AnyDevConfig,
	AnyDevEnvironment,
	AppConfig,
	ComputedEnvVars,
	ComputedPorts,
	ComputedPublicUrls,
	DevConfig,
	DevConfigContext,
	DevEnvironmentFor,
	EnvValues,
	PrismaConfig,
	ServiceConfig,
	TypedAppDefinitions,
} from ".";

// `bun test` runs this file but does not typecheck it: only `bun run typecheck`
// (`bun check`) evaluates the assertions below, and `lint` runs both. The
// point is that a type silently widening back to `string` or `EnvValues` fails
// the build instead of quietly degrading every consumer's inference.
//
// The factory probes are never called. `createDevEnvironment` allocates and
// claims a port block in `~/.buncargo/offsets.json`, so instantiating one at
// import time would make a type test write machine state.

type Expect<T extends true> = T;
type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? true
		: false;

const config = defineDevConfig({
	projectPrefix: "guardrails",
	services: {
		postgres: service.postgres(),
		mailpit: service.mailpit(),
	},
	apps: {
		web: {
			port: 3000,
			devCommand: "bun run dev",
			staticEnv: { WEB_STATIC: "static" },
			envVars: (ports) => ({ WEB_DERIVED: String(ports.web) }),
		},
		api: {
			port: 3001,
			devCommand: "bun run dev",
			captures: {
				token: { pattern: /token: (\S+)/, as: "value", env: "API_TOKEN" },
			},
		},
	},
	env: (ports) => ({ VITE_PORT: ports.web }),
});

declare const env: ReturnType<
	typeof createDevEnvironment<
		typeof config.services,
		NonNullable<typeof config.apps>,
		{ VITE_PORT: number }
	>
>;

type Env = typeof env;
type SharedEnv = ReturnType<Env["buildEnvVars"]>;
type WebEnv = ReturnType<typeof env.buildAppEnvVars<"web">>;

// The declared instantiation above has to match what the factory actually
// infers from the config, or every assertion below tests the wrong type.
function _probeFactoryInference() {
	const inferred = createDevEnvironment(config);
	type _FactoryMatchesDeclared = Expect<Equal<typeof inferred, Env>>;
	return inferred;
}

type _AppKeys = Expect<Equal<keyof Env["apps"], "web" | "api">>;
type _ServiceKeys = Expect<
	Equal<keyof Env["services"], "postgres" | "mailpit">
>;
type _PortKeys = Expect<
	Equal<
		keyof Env["ports"],
		"postgres" | "mailpit" | "mailpitSecondary" | "web" | "api"
	>
>;

// A built environment is stringified for child processes, so every value is a
// string no matter what the overlay declared.
type _OverlayKeyIsPresent = Expect<Equal<SharedEnv["VITE_PORT"], string>>;
type _DerivedPortIsPresent = Expect<Equal<SharedEnv["WEB_PORT"], string>>;
type _DerivedUrlIsPresent = Expect<Equal<SharedEnv["POSTGRES_URL"], string>>;
// A hyphenated key's names carry an underscore, as `envName` writes them.
type HyphenEnv = ComputedEnvVars<
	{ "my-db": ServiceConfig & { port: number } },
	Record<never, AppConfig>
>;
type _HyphenStemIsUnderscored = Expect<Equal<HyphenEnv["MY_DB_PORT"], string>>;

// A service preset's `staticEnv` reaches the shared surface.
type _ServiceStaticEnv = Expect<Equal<SharedEnv["SMTP_HOST"], string>>;

// Host-only vars are optional: `env-vars.ts` sets them only when hosts are on.
type _HostOnlyOptional = Expect<
	Equal<SharedEnv["NODE_EXTRA_CA_CERTS"], string | undefined>
>;
// A capture's `env` is set once the app prints the value.
type _CaptureEnvOptional = Expect<
	Equal<SharedEnv["API_TOKEN"], string | undefined>
>;

// `getEnvVar` is the surface that keeps the overlay's declared type, so a
// `vite.config.ts` reading a port gets a `number` rather than a string.
function _probeGetEnvVar() {
	const vitePort = getEnvVar(config, "VITE_PORT");
	type _OverlayTypeSurvives = Expect<Equal<typeof vitePort, number>>;

	const dbUrl = getEnvVar(config, "DATABASE_URL");
	type _ComputedNameStaysWide = Expect<
		Equal<typeof dbUrl, string | number | undefined>
	>;

	// `getEnvVar` answers what the run has: captures and the workspace id.
	const token = getEnvVar(config, "API_TOKEN");
	const workspace = getEnvVar(config, "BUNCARGO_WORKSPACE_ID");

	// @ts-expect-error - "NOPE" is not a name this config produces
	return [vitePort, dbUrl, token, workspace, getEnvVar(config, "NOPE")];
}

type _RejectsUnknownName = Expect<
	Equal<"NOPE" extends keyof SharedEnv ? true : false, false>
>;
// An app's own `envVars` / `staticEnv` stay off the shared surface.
type _AppKeysNotShared = Expect<
	Equal<"WEB_DERIVED" extends keyof SharedEnv ? true : false, false>
>;

// A wide `EnvValues` overlay must not reopen the record either.
type WideEnv = ComputedEnvVars<
	{ postgres: ServiceConfig },
	{ web: AppConfig },
	EnvValues
>;
type _WideRejectsUnknown = Expect<
	Equal<"ANYTHING" extends keyof WideEnv ? true : false, false>
>;

// `ComputedPorts` has no index signature either, so a typo is not a `number`.
type _PortsAreClosed = Expect<
	Equal<
		"typo" extends keyof ComputedPorts<
			{ postgres: ServiceConfig },
			{ web: AppConfig }
		>
			? true
			: false,
		false
	>
>;

type _AppEnvHasDerived = Expect<Equal<WebEnv["WEB_DERIVED"], string>>;
type _AppEnvHasStatic = Expect<Equal<WebEnv["WEB_STATIC"], string>>;
type _AppEnvHasPort = Expect<Equal<WebEnv["PORT"], string>>;
type _AppEnvHasHost = Expect<Equal<WebEnv["HOST"], string>>;
type _AppEnvKeepsShared = Expect<Equal<WebEnv["VITE_PORT"], string>>;

const noAppsConfig = defineDevConfig({
	projectPrefix: "guardrails",
	services: { postgres: service.postgres() },
});

type _TypedConfigIsAny = Expect<
	Equal<typeof config extends AnyDevConfig ? true : false, true>
>;
// The no-apps instantiation has to widen too, or a config without `apps` cannot
// reach the runtime-generic helpers at all.
type _NoAppsConfigIsAny = Expect<
	Equal<typeof noAppsConfig extends AnyDevConfig ? true : false, true>
>;
type _TypedEnvironmentIsAny = Expect<
	Equal<Env extends AnyDevEnvironment ? true : false, true>
>;
// `prisma.service` and `prisma.urlEnvVar` are keyed on the config.
type _PrismaServiceIsKeyed = Expect<
	Equal<
		NonNullable<
			PrismaConfig<{ postgres: ServiceConfig }, { web: AppConfig }>["service"]
		>,
		"postgres"
	>
>;
// The service and app records widen on their own, which is what lets the
// planning and docker modules keep `Record<string, …>` signatures cast-free.
type _ServicesWiden = Expect<
	Equal<
		typeof config.services extends Record<string, ServiceConfig> ? true : false,
		true
	>
>;
type _AppsWiden = Expect<
	Equal<
		NonNullable<typeof config.apps> extends Record<string, AppConfig>
			? true
			: false,
		true
	>
>;

// A start's options and result are keyed by the config's apps, and its
// tunnels by what it exposes.
function _probeStartKeys() {
	const options = {
		// @ts-expect-error - "mobile" is not a configured app key
		onlyApps: ["mobile"],
	} satisfies Parameters<Env["start"]>[0];
	const pids: NonNullable<Awaited<ReturnType<Env["start"]>>> = { web: 1 };
	const web: number | undefined = pids.web;
	// @ts-expect-error - "typo" is not a configured app key
	const typo = pids.typo;
	const tunnels = {
		// @ts-expect-error - "mobile" is not an exposed service or app
		names: ["mobile"],
	} satisfies Parameters<Env["openPublicTunnels"]>[0];
	return [options, web, typo, tunnels];
}

function _probePartialTypeArguments() {
	const services = { postgres: service.postgres() };
	const apps = { web: { port: 3000, devCommand: "bun run dev" } };

	// Only `TApps` has a default, so supplying two arguments cannot bind
	// `typeof apps` to `TEnv` and erase the overlay keys. Passing explicit
	// arguments at all is the mistake; this asserts it is a loud one.
	// @ts-expect-error - explicit type arguments suppress inference
	return defineDevConfig<typeof services, typeof apps>({
		projectPrefix: "partial",
		services,
		apps,
		env: () => ({ VITE_PORT: 3000 }),
	});
}

// `publicUrls` names exactly what opted into `expose`, and so do the
// `*_PUBLIC_URL` names `getEnvVar` takes.
function _probePublicUrls() {
	const exposed = defineDevConfig({
		projectPrefix: "typed",
		services: {
			postgres: {
				port: 5432,
				expose: true,
				docker: { image: "postgres:16-alpine" },
			},
		},
		apps: {
			api: {
				port: 3000,
				devCommand: "bun run dev",
				expose: true,
				envVars: (_ports, _urls, { publicUrls }) => {
					const maybeApi: string | undefined = publicUrls.api;
					const maybePostgres: string | undefined = publicUrls.postgres;
					return {
						PUBLIC_API_URL: maybeApi ?? "",
						PUBLIC_POSTGRES_URL: maybePostgres ?? "",
					};
				},
			},
		},
	});

	const partly = defineDevConfig({
		projectPrefix: "typed",
		services: {
			postgres: { port: 5432, docker: { image: "postgres:16-alpine" } },
		},
		apps: {
			api: { port: 3000, devCommand: "bun run dev", expose: true },
			web: { port: 5173, devCommand: "bun run dev" },
		},
	});
	type PublicUrls = ComputedPublicUrls<
		typeof partly.services,
		NonNullable<typeof partly.apps>
	>;
	const exposedApi: string | undefined = ({} as PublicUrls).api;
	// @ts-expect-error - postgres did not opt into expose
	void ({} as PublicUrls).postgres;
	// @ts-expect-error - web did not opt into expose
	void ({} as PublicUrls).web;

	const apiPublicUrl: string | number | undefined = getEnvVar(
		partly,
		"API_PUBLIC_URL",
	);
	// @ts-expect-error - web is not exposed, so WEB_PUBLIC_URL never exists
	getEnvVar(partly, "WEB_PUBLIC_URL");
	return [exposed, exposedApi, apiPublicUrl];
}

// `getEnvVar` takes the computed names of every service and app, declared
// service env outputs, overlay keys (keeping their types) and host-only names.
function _probeGetEnvVarNames() {
	const config = defineDevConfig({
		projectPrefix: "typed",
		services: {
			postgres: service.postgres({ database: "typed" }),
			nats: service.custom({
				port: 4222,
				env: { NATS_URL: "url" },
				docker: { image: "nats:2-alpine" },
			}),
		},
		apps: {
			api: { port: 3000, devCommand: "bun run api" },
			platform: { port: 5173, devCommand: "bun run web" },
		},
		env: (ports, urls) => ({
			VITE_PORT: ports.platform,
			VITE_API_URL: urls.api,
		}),
	});
	const names: (string | number | undefined)[] = [
		getEnvVar(config, "DATABASE_URL"),
		getEnvVar(config, "NATS_URL"),
		getEnvVar(config, "API_URL"),
		getEnvVar(config, "PLATFORM_PORT"),
		getEnvVar(config, "NODE_EXTRA_CA_CERTS"),
		getEnvVar(config, "__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS"),
	];
	const vitePort: number = getEnvVar(config, "VITE_PORT");
	const viteApiUrl: string = getEnvVar(config, "VITE_API_URL");
	// @ts-expect-error - overlay key was never declared
	getEnvVar(config, "NOT_A_REAL_VAR");

	// A wide `EnvValues` overlay does not unlock arbitrary names.
	const wide = defineDevConfig({
		projectPrefix: "typed",
		services: { postgres: service.postgres({ database: "typed" }) },
		apps: { api: { port: 3000, devCommand: "bun run api" } },
		env: (ports) => ({ VITE_PORT: ports.postgres }) as EnvValues,
	});
	const postgresPort: string | number | undefined = getEnvVar(
		wide,
		"POSTGRES_PORT",
	);
	// @ts-expect-error - wide EnvValues must not unlock arbitrary names
	getEnvVar(wide, "VITE_PORT");
	return [names, vitePort, viteApiUrl, postgresPort];
}

// An app's `requiredServices` and `requiredApps`, a task's `app`, a profile's
// `apps` and `options.primaryApp` name the config's own keys. Each
// rejected config sits in a variable so the error lands on the call's line:
// tsc reports a failed overload at the call, `bun check` at the property, and
// one directive has to satisfy both.
function _probeConfigKeyReferences() {
	const accepted = defineDevConfig({
		projectPrefix: "typed",
		services: { postgres: { port: 5432 }, redis: { port: 6379 } },
		apps: {
			api: {
				port: 3000,
				devCommand: "bun run api",
				requiredServices: ["postgres"],
			},
			expo: {
				port: 8081,
				devCommand: "bun run expo",
				requiredApps: ["api"],
				requiredServices: ["redis"],
			},
		},
		typecheck: { include: ["scripts"] },
	});
	const base = {
		projectPrefix: "typed",
		services: { postgres: { port: 5432 } },
		apps: { api: { port: 3000, devCommand: "bun run api" } },
	};
	const unknownApp = {
		...base,
		apps: {
			...base.apps,
			web: { port: 5173, devCommand: "bun run web", requiredApps: ["missing"] },
		},
	} as const;
	// @ts-expect-error - "missing" is not a configured app
	defineDevConfig(unknownApp);
	const unknownService = {
		...base,
		apps: {
			worker: {
				port: 3001,
				devCommand: "bun run worker",
				requiredServices: ["nats"],
			},
		},
	} as const;
	// @ts-expect-error - "nats" is not a configured service
	defineDevConfig(unknownService);
	const withTask = {
		...base,
		tasks: { seed: { command: "x", app: "web" } },
	} as const;
	// @ts-expect-error - "web" is not a configured app
	defineDevConfig(withTask);
	const withProfile = {
		...base,
		profiles: { full: { apps: ["web"] } },
	} as const;
	// @ts-expect-error - "web" is not a configured app
	defineDevConfig(withProfile);

	const hosted: DevConfig<{ postgres: ServiceConfig }, { api: AppConfig }> = {
		...base,
	};
	// @ts-expect-error - "web" is not a configured app key
	hosted.options = { hosts: true, primaryApp: "web" };
	return accepted;
}

// A config returned from a factory keeps its app keys and overlay types.
function _probeFactoryConfig() {
	function createConfig(e2e = false) {
		return defineDevConfig({
			projectPrefix: "typed",
			services: {
				postgres: service.postgres({ database: "typed" }),
				redis: service.redis(),
			},
			apps: {
				api: {
					port: 3000,
					expose: true,
					devCommand: "bun run api",
					requiredServices: ["postgres", "redis"],
				},
				platform: {
					port: 5173,
					expose: true,
					devCommand: "bun run web",
					requiredApps: ["api"],
				},
				expoApp: {
					port: 8081,
					devCommand: "bunx expo start",
					healthEndpoint: false,
					expose: true,
					requiredApps: ["api"],
					envVars: (_ports, _urls, { publicUrls }) => ({
						...(publicUrls.expoApp
							? { EXPO_PACKAGER_PROXY_URL: publicUrls.expoApp }
							: {}),
					}),
				},
			},
			env: (ports, urls, { publicUrls, localIp }) => ({
				VITE_API_URL: publicUrls.api ?? urls.api,
				VITE_PORT: ports.platform,
				EXPO_PUBLIC_API_URL: publicUrls.api ?? `http://${localIp}:${ports.api}`,
				...(e2e ? { E2E_TEST: "true" } : {}),
			}),
			options: e2e ? undefined : { hosts: true, primaryApp: "platform" },
		});
	}

	const config = createConfig();
	type Apps = NonNullable<typeof config.apps>;
	type _AppKeys = Expect<Equal<keyof Apps, "api" | "platform" | "expoApp">>;
	const apiPort: Apps["api"]["port"] = 3000;
	const vitePort: number = getEnvVar(config, "VITE_PORT");
	const viteApiUrl: string = getEnvVar(config, "VITE_API_URL");
	// @ts-expect-error - overlay key was never declared
	getEnvVar(config, "NOT_A_REAL_VAR");
	return [apiPort, vitePort, viteApiUrl];
}

describe("getEnvVar", () => {
	it("answers an overlay's values typed, and leaves unset what a run sets later", () => {
		const config = defineDevConfig({
			projectPrefix: "typed",
			services: { postgres: service.postgres({ database: "typed" }) },
			apps: {
				api: { port: 3000, devCommand: "bun run api", expose: true },
				platform: { port: 5173, devCommand: "bun run web" },
			},
			env: (ports, urls) => ({
				VITE_PORT: ports.platform,
				VITE_API_URL: urls.api,
			}),
		});

		expect(getEnvVar(config, "VITE_PORT")).toBeNumber();
		expect(getEnvVar(config, "VITE_PORT")).toBeGreaterThan(0);
		expect(getEnvVar(config, "VITE_API_URL")).toMatch(/^http:\/\//);
		// No tunnel is open and named hosts are off.
		expect(getEnvVar(config, "API_PUBLIC_URL")).toBeUndefined();
		expect(getEnvVar(config, "NODE_EXTRA_CA_CERTS")).toBeUndefined();
		expect(
			getEnvVar(config, "__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS"),
		).toBeUndefined();
	});
});

// Merging reusable configs retains new keys and replaces overlapping value types.
function _probeMergedConfig() {
	const base = defineDevConfig({
		projectPrefix: "merge-types",
		services: { db: service.postgres() },
		apps: { api: { port: 3000, devCommand: false } },
		env: () => ({ MODE: "base" as const, BASE: 1 }),
	});
	const merged = mergeConfigs(base, {
		services: { cache: service.redis() },
		apps: { web: { port: 5173, devCommand: "npm run dev" } },
		env: (ports) => ({
			MODE: "override" as const,
			CACHE: ports.cache,
			WEB: ports.web,
		}),
	});
	type _Services = Expect<Equal<keyof typeof merged.services, "db" | "cache">>;
	type _Apps = Expect<
		Equal<keyof NonNullable<typeof merged.apps>, "api" | "web">
	>;
	type Overlay = ReturnType<NonNullable<typeof merged.env>>;
	type _OverrideWins = Expect<Equal<Overlay["MODE"], "override">>;
	type _OverlayKeys = Expect<
		Equal<keyof Overlay, "BASE" | "MODE" | "CACHE" | "WEB">
	>;
	const env = createDevEnvironment(merged);
	const url: string = env.urls.web;
	const value: number = getEnvVar(merged, "CACHE");
	// @ts-expect-error - merging does not widen the namespace to arbitrary keys
	getEnvVar(merged, "MISSING");
	return { url, value };
}

function _probeMergeWithoutBaseApps() {
	const merged = mergeConfigs(
		{ projectPrefix: "no-app-base", services: {} },
		{ apps: { web: { port: 3000, devCommand: "pnpm dev" } } },
	);
	type _Apps = Expect<Equal<keyof NonNullable<typeof merged.apps>, "web">>;
	return merged;
}

function _probeMergeAddingFirstEnvBuilder() {
	const base = defineDevConfig({
		projectPrefix: "first-overlay",
		services: {},
	});
	const merged = mergeConfigs(base, { env: () => ({ FEATURE: "enabled" }) });
	type _EnvKeys = Expect<
		Equal<keyof ReturnType<NonNullable<typeof merged.env>>, "FEATURE">
	>;
	const value: string = getEnvVar(merged, "FEATURE");
	const raw = mergeConfigs(
		{ projectPrefix: "raw-overlay", services: {} },
		{ env: () => ({ FLAG: 1 }) },
	);
	type _RawEnvKeys = Expect<
		Equal<keyof ReturnType<NonNullable<typeof raw.env>>, "FLAG">
	>;
	return { value, raw };
}

// A misspelt app key is inferred into `TApps`; the definitions `defineDevConfig`
// checks against turn it into `never`, so no value can satisfy it.
type _MisspeltAppKey = Expect<
	Equal<
		TypedAppDefinitions<
			Record<string, never>,
			{ api: { port: 3000; devCommand: "dev"; healthEndpont: "/health" } }
		>["api"]["healthEndpont"],
		never
	>
>;

function _probeBarePresetKey() {
	const config = defineDevConfig({
		projectPrefix: "bare",
		services: { postgres: { port: 5432 }, db: service.postgres() },
	});
	// A bare preset key derives its preset's env, like the helper does.
	const bare: string | number | undefined = getEnvVar(config, "DATABASE_URL");
	return bare;
}

// Integration-added keys are typed through the config's own `integrations`
// tuple: a name compiles only in a config that lists the integration adding it.
function _probeIntegrationAddedKeys() {
	const withSupabase = defineDevConfig({
		projectPrefix: "supabase-keys",
		services: {},
		apps: {
			web: {
				port: 5173,
				devCommand: "bun run dev",
				requiredServices: ["supabase", "supabaseDb"],
			},
		},
		tasks: { types: { command: "bun gen", requiredServices: ["supabaseDb"] } },
		integrations: [supabase()],
	});
	const withoutSupabase = defineDevConfig({
		projectPrefix: "supabase-keys",
		services: {},
		apps: {
			web: {
				port: 5173,
				devCommand: "bun run dev",
				// @ts-expect-error - no integration in this config adds "supabase"
				requiredServices: ["supabase"],
			},
		},
	});
	const functionsOff = defineDevConfig({
		projectPrefix: "supabase-functions",
		services: {},
		// @ts-expect-error - "supabaseFunctions" needs `functions: true`
		profiles: { edge: { apps: ["supabaseFunctions"] } },
		integrations: [supabase()],
	});
	const functionsOn = defineDevConfig({
		projectPrefix: "supabase-functions",
		services: {},
		profiles: { edge: { apps: ["supabaseFunctions"] } },
		integrations: [supabase({ functions: true })],
	});
	const firebaseAndShopify = defineDevConfig({
		projectPrefix: "firebase-keys",
		services: {},
		apps: {
			web: {
				port: 3000,
				devCommand: "next dev",
				startAfter: ["firebase"],
				requiredApps: ["shopify"],
				secrets: [
					{ path: "/web" },
					{ environment: "prod", path: "/functions", only: ["UNLEASH_KEY"] },
				],
			},
		},
		seed: {
			command: "plantr",
			afterApps: ["firebase"],
		},
		profiles: {
			full: {
				apps: ["web", "firebase", "shopify"],
				env: (ports) => ({ WEB_COPY: ports.web }),
				secrets: { environment: "dev" },
			},
			cloud: {
				env: { FIRESTORE_EMULATOR_HOST: undefined },
				secrets: false,
			},
		},
		integrations: [firebase(), shopify()],
	});
	const seedWithoutFirebase = defineDevConfig({
		projectPrefix: "seed-no-firebase",
		services: {},
		apps: { web: { port: 3000, devCommand: "next dev" } },
		seed: {
			command: "plantr",
			// @ts-expect-error - no integration in this config adds "firebase"
			afterApps: ["firebase"],
		},
	});
	type _FirebaseAndShopifyIsAny = Expect<
		Equal<typeof firebaseAndShopify extends AnyDevConfig ? true : false, true>
	>;
	const misspelt = defineDevConfig({
		projectPrefix: "misspelt",
		services: {},
		apps: {
			// @ts-expect-error - a misspelt app option is never a valid key
			api: { port: 3000, devCommand: "dev", healthEndpont: "/health" },
		},
	});
	// An integration's names never become one of the config's own keys.
	type _OwnAppsOnly = Expect<
		Equal<keyof NonNullable<typeof firebaseAndShopify.apps>, "web">
	>;
	// A profile's tasks name apps and services like the config's, its
	// `apps` may be "all", and its `integrations` object takes the options of
	// the integrations the config has, by name.
	const profiled = defineDevConfig({
		projectPrefix: "profiled",
		services: { postgres: service.postgres() },
		apps: { web: { port: 3000, devCommand: "next dev" } },
		tasks: { codegen: { command: "bun codegen" } },
		profiles: {
			default: { apps: ["web"] },
			all: { apps: "all" },
			empty: {},
			functions: {
				integrations: {
					firebase: { emulators: ["functions"], functionsEnv: {} },
				},
				tasks: {
					codegen: false,
					functions: {
						command: "bun run build:functions",
						app: "firebase",
						requiredServices: ["postgres"],
						onAppReady: ["firebase"],
					},
				},
			},
			typos: {
				tasks: {
					// @ts-expect-error - "mobile" is not a configured app key
					seed: { command: "plantr", app: "mobile" },
					// @ts-expect-error - "redis" is not a configured service key
					reset: { command: "reset", requiredServices: ["redis"] },
				},
			},
			misnamed: {
				integrations: {
					// @ts-expect-error - no integration in this config is named "supabase"
					supabase: { functions: true },
				},
			},
			badOption: {
				integrations: {
					// @ts-expect-error - "emulatorz" is not a firebase() option
					firebase: { emulatorz: ["auth"] },
				},
			},
		},
		integrations: [firebase()],
	});
	const noOptions = defineDevConfig({
		projectPrefix: "no-options",
		services: {},
		apps: { web: { port: 3000, devCommand: "next dev" } },
		profiles: {
			// @ts-expect-error - no integration in this config takes options
			lite: { integrations: { firebase: { emulators: ["auth"] } } },
		},
	});
	return [
		withSupabase,
		withoutSupabase,
		functionsOff,
		functionsOn,
		seedWithoutFirebase,
		misspelt,
		profiled,
		noOptions,
	];
}

// Cross-repo links narrow `ctx.links`, `env.links` and `profiles.<name>.links`
// to the config's declared link aliases.
function _probeLinksInference() {
	const linked = defineDevConfig({
		projectPrefix: "kanpla",
		services: {},
		links: {
			backend: {
				project: "kanpla-backend",
				path: "../backend",
				apps: ["core"],
			},
		},
		exportEnv: ["NEXT_PUBLIC_FIREBASE_CONFIG"],
		apps: {
			api: {
				port: 1000,
				devCommand: "pnpm dev",
				envVars: (_ports, _urls, ctx) => ({
					BB_CORE_URL: ctx.links.backend?.urls.core,
					// @ts-expect-error - "typo" is not a configured link alias
					NOPE: ctx.links.typo?.urls.core,
				}),
			},
		},
		env: (_ports, _urls, ctx) => ({
			NEXT_PUBLIC_BB_CORE_URL: ctx.links.backend?.urls.core,
			// @ts-expect-error - "typo" is not a configured link alias
			BAD_LINK: ctx.links.typo?.urls.core,
		}),
		hooks: {
			afterServers: async (ctx) => {
				const _url: string | undefined = ctx.links.backend?.urls.core;
				// @ts-expect-error - "typo" is not a configured link alias
				const _bad = ctx.links.typo;
				void [_url, _bad];
			},
		},
		profiles: {
			cloud: {
				links: { backend: false },
			},
			badProfile: {
				// @ts-expect-error - "unknown" is not a configured link alias
				links: { unknown: false },
			},
		},
	});

	type _LinkedConfigIsAny = Expect<
		Equal<typeof linked extends AnyDevConfig ? true : false, true>
	>;
	const linkedEnv = createDevEnvironment(linked);
	type _LinkedEnvIsAny = Expect<
		Equal<typeof linkedEnv extends AnyDevEnvironment ? true : false, true>
	>;
	const coreUrl: string | undefined = linkedEnv.links.backend?.urls.core;
	// @ts-expect-error - "typo" is not a configured link alias
	const badEnvLink = linkedEnv.links.typo;

	// A config without `links` narrows `ctx.links`, `env.links` and `profiles.*.links`
	// to `Record<never, never>`, rejecting arbitrary typos.
	const unlinked = defineDevConfig({
		projectPrefix: "unlinked",
		services: {},
		env: (_ports, _urls, ctx) => ({
			// @ts-expect-error - no links configured on this config
			BAD: ctx.links.typo?.urls.api,
		}),
		profiles: {
			p: {
				// @ts-expect-error - no links configured on this config
				links: { typo: false },
			},
		},
	});
	const unlinkedEnv = createDevEnvironment(unlinked);
	// @ts-expect-error - no links configured on this config
	const badUnlinked = unlinkedEnv.links.typo;

	// `mergeConfigs` preserves base links and adds override links.
	const mergedLinks = mergeConfigs(linked, {
		links: {
			emails: { project: "kanpla-emails" },
		},
		env: (_ports, _urls, ctx) => ({
			CORE: ctx.links.backend?.urls.core,
			EMAILS: ctx.links.emails?.urls.emails,
			// @ts-expect-error - "missing" is in neither base nor override links
			MISSING: ctx.links.missing?.urls.core,
		}),
	});
	const mergedLinksEnv = createDevEnvironment(mergedLinks);
	const mergedBackend: string | undefined =
		mergedLinksEnv.links.backend?.urls.core;
	const mergedEmails: string | undefined =
		mergedLinksEnv.links.emails?.urls.emails;
	// @ts-expect-error - "missing" is not a merged link alias
	const badMergedLink = mergedLinksEnv.links.missing;

	return [
		coreUrl,
		badEnvLink,
		badUnlinked,
		mergedBackend,
		mergedEmails,
		badMergedLink,
	];
}

// External config factories preserve `ctx` typing, inner callback inference,
// and `DevEnvironmentFor<typeof factory>` unwrapping, while keeping the
// returned value callable rather than assignable to `AnyDevConfig`.
function _probeFactoryConfigs() {
	const wrappedFactory = defineDevConfig((ctx) => ({
		projectPrefix: "external",
		services: { postgres: service.postgres() },
		apps: {
			web: {
				port: 3000,
				devCommand: "bun dev",
				overlay: {
					paths: ["/login"],
					script: `${ctx.configDir}/overlay.js`,
				},
			},
		},
		seed: {
			command: "bun seed.ts",
			cwd: ctx.root,
		},
		env: (ports, urls) => ({
			WEB_PORT: ports.web,
			WEB_URL: urls.web,
			PG_PORT: ports.postgres,
			ROOT: ctx.root,
		}),
	}));

	const evaluated = wrappedFactory({ root: "/repo", configDir: "/cfg" });
	type _WrappedIsFactory = Expect<
		Equal<typeof wrappedFactory extends AnyDevConfig ? true : false, false>
	>;
	type _EvaluatedIsAny = Expect<
		Equal<typeof evaluated extends AnyDevConfig ? true : false, true>
	>;
	type _WrappedEnv = DevEnvironmentFor<typeof wrappedFactory>;
	type _WrappedRoot = Expect<Equal<typeof evaluated.projectPrefix, string>>;
	type _WrappedEnvVars = ReturnType<_WrappedEnv["buildEnvVars"]>;
	type _WrappedWebUrl = Expect<Equal<_WrappedEnvVars["WEB_URL"], string>>;

	const plainFactory = (ctx: DevConfigContext) =>
		defineDevConfig({
			projectPrefix: "external-plain",
			services: {},
			apps: {
				api: { port: 4000, devCommand: "bun api" },
			},
			env: (ports) => ({
				API_PORT: ports.api,
				CFG_DIR: ctx.configDir,
			}),
		});

	type _PlainEnv = DevEnvironmentFor<typeof plainFactory>;
	type _PlainApiPort = Expect<Equal<_PlainEnv["ports"]["api"], number>>;
	type _PlainEnvVars = ReturnType<_PlainEnv["buildEnvVars"]>;
	type _PlainCfgDir = Expect<Equal<_PlainEnvVars["CFG_DIR"], string>>;

	// @ts-expect-error - a factory must be evaluated before `createDevEnvironment`
	const _bad = createDevEnvironment(wrappedFactory);
	return [evaluated, plainFactory, _bad];
}
