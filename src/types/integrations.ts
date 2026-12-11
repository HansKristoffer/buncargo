import type { AppConfig, SecretsScopeInput } from "./app";
import type { PreflightStep, SetupCheck } from "./commands";
import type { DevConfig } from "./config";
import type { AnyDevEnvironment } from "./environment";
import type { DevHooks, HookContext } from "./hooks";
import type { ResolvedApp } from "./resolved";
import type { ServiceConfig } from "./service";

/**
 * The app and service keys an integration adds to a config, as string literal
 * unions: `{ apps: "firebase" }`, `{ services: "supabase" | "supabaseDb" }`.
 * They are what lets an app's `requiredServices`, `requiredApps` and
 * `startAfter`, `tasks` and `profiles` name them.
 */
export interface IntegrationAdds {
	apps?: string;
	services?: string;
	/**
	 * The options a profile may override without building the integration
	 * again, under the integration's name: `{ firebase: FirebaseIntegrationOptions }`.
	 * Declared by an integration that implements
	 * {@link BuncargoIntegration.withOptions}; it is what types
	 * `profiles.<name>.integrations: { firebase: { ... } }`.
	 */
	options?: Record<string, object>;
}

type AddedNames<
	TIntegrations extends readonly unknown[],
	TKind extends keyof IntegrationAdds,
> = TIntegrations[number] extends infer TIntegration
	? TIntegration extends { readonly "~adds"?: infer TAdds }
		? TAdds extends { [K in TKind]?: infer TName }
			? string extends TName
				? never
				: Extract<TName, string>
			: never
		: never
	: never;

/** App keys the integrations of an `integrations` tuple add. */
export type IntegrationAppKeys<TIntegrations extends readonly unknown[]> =
	AddedNames<TIntegrations, "apps">;

/** Service keys the integrations of an `integrations` tuple add. */
export type IntegrationServiceKeys<TIntegrations extends readonly unknown[]> =
	AddedNames<TIntegrations, "services">;

/**
 * The `options` the integrations of an `integrations` tuple declare, as a
 * union of `{ <name>: Options }` records; `never` when none declares any (or
 * the tuple's integrations are only known as `BuncargoIntegration`).
 */
export type IntegrationOptions<TIntegrations extends readonly unknown[]> =
	TIntegrations[number] extends infer TIntegration
		? TIntegration extends { readonly "~adds"?: infer TAdds }
			? TAdds extends { options?: infer TOptions }
				? TOptions extends object
					? string extends keyof TOptions
						? never
						: TOptions
					: never
				: never
			: never
		: never;

type KeysOfUnion<T> = T extends unknown ? keyof T : never;
type ValueInUnion<T, K extends PropertyKey> =
	T extends Readonly<Record<K, infer V>> ? V : never;

/**
 * The object form of `profiles.<name>.integrations`: options merged over a
 * configured integration's own, by its name. With no integration declaring
 * `options`, every name is rejected.
 */
export type ProfileIntegrationOptions<TOptions extends object> = [
	TOptions,
] extends [never]
	? Readonly<Record<string, never>>
	: {
			readonly [K in Extract<KeysOfUnion<TOptions>, string>]?: Partial<
				ValueInUnion<TOptions, K>
			>;
		};

/** A config as an integration sees it: keys are only known as strings. */
export type IntegrationConfig = DevConfig<
	Record<string, ServiceConfig>,
	Record<string, AppConfig>
>;

/** What {@link BuncargoIntegration.config} is told besides the config. */
export interface IntegrationConfigContext {
	/**
	 * The checkout root: read project files relative to this, not the working
	 * directory, which is wherever inside the checkout `buncargo` was run.
	 */
	root: string;
	/**
	 * True when loaded from an external config (outside `root`). Integrations
	 * should write generated artifacts into `getProjectStateDir(root)` instead
	 * of modifying `root`.
	 */
	external?: boolean;
}

/** One app, as handed to {@link BuncargoIntegration.appEnv} and `describeApp`. */
export interface IntegrationAppContext {
	name: string;
	config: ResolvedApp;
	/** Its allocated port; absent for workers. */
	port?: number;
	root: string;
	workspaceId: string;
	/** Set when the active profile restricts the config to a subset of apps. */
	activeApps?: ReadonlySet<string>;
	/**
	 * The variables that point this app at the run's egress proxy, when the
	 * guard covers it and the proxy is up (see `HookContext.egressEnv`).
	 */
	egressEnv?: Readonly<Record<string, string>>;
	/**
	 * The `PATH` buncargo gives the app when it sets one (`node: "project"`
	 * puts the chosen Node first), for an integration that puts directories of
	 * its own ahead of it. Absent: the app gets buncargo's own `PATH`.
	 */
	path?: string;
}

/**
 * Report a step of an app's process that its own output does not show (an
 * integration's rebuild): recorded with its `milestones` on the app's row in
 * the run registry (`buncargo status`, `wait --step`, `restart --wait`),
 * written to its log and `buncargo.log`, and printed in stream mode.
 * `failed` marks one that went wrong, which ends a `wait --step`.
 */
export type AppStepReporter = (
	text: string,
	options?: { failed?: boolean },
) => void;

/** What the run hands an app's `onAppReady`, bound to the process that became ready. */
export interface AppReadyTools {
	step: AppStepReporter;
	/**
	 * Restart the app, as a `watch` change would (an app the user stopped
	 * stays stopped); `reason` shows in its output. Resolves to whether its
	 * process was replaced.
	 */
	restart(reason: string): Promise<boolean>;
}

/** One app that just passed readiness, handed to {@link BuncargoIntegration.onAppReady}. */
export interface IntegrationAppReadyContext extends IntegrationAppContext {
	ports: Readonly<Record<string, number>>;
	urls: Readonly<Record<string, string>>;
	loopbackUrls: Readonly<Record<string, string>>;
	signal?: AbortSignal;
	/**
	 * Whether the run watches files (`dev --no-watch` turns it off), for an
	 * integration that watches some of its own. Buncargo always sets it; it is
	 * optional only for direct callers.
	 */
	watch?: boolean;
	/**
	 * Report a step of this app's process (see {@link AppStepReporter}).
	 * Dropped once that process is replaced or stopped.
	 */
	step: AppStepReporter;
	/** Restart the app (see {@link AppReadyTools.restart}); `false` once this process is gone. */
	restart: AppReadyTools["restart"];
}

/** The runtime an integration command gets. */
export interface IntegrationCommandContext {
	/** Arguments after `buncargo <integration> <command>`. */
	args: string[];
	/** Monorepo root of the working directory, when there is one. */
	root: string | undefined;
	/** Load `dev.config.ts`. Commands that only read the run registry skip it. */
	loadEnv(): Promise<AnyDevEnvironment>;
}

/** `buncargo <integration> <name>`. */
export interface IntegrationCommand {
	summary: string;
	usage?: string;
	/** Returns the exit code. */
	run(ctx: IntegrationCommandContext): number | Promise<number>;
}

/**
 * Project-type knowledge packaged for any config: `buncargo/shopify`,
 * `buncargo/expo`. A plain object, so writing one needs nothing from buncargo
 * but these types.
 *
 * `TAdds` names the apps and services its `config()` adds, so a config that
 * lists it can reference them: a factory returning
 * `BuncargoIntegration<{ apps: "stripeListen" }>` makes
 * `startAfter: ["stripeListen"]` compile, and only in configs that list it.
 */
export interface BuncargoIntegration<
	TAdds extends IntegrationAdds = Record<never, never>,
> {
	/** Type-only: carries `TAdds` to `defineDevConfig`. Never set at runtime. */
	readonly "~adds"?: TAdds;
	/** Also its CLI namespace: `buncargo <name> <command>`. */
	name: string;
	/**
	 * This integration built again with `options` merged over the ones it was
	 * made with: what `profiles.<name>.integrations: { <name>: { ... } }`
	 * swaps in for the active profile. A factory-made integration implements
	 * it by calling its factory with the merged options, and declares their
	 * type as `TAdds["options"]`.
	 */
	withOptions?(options: object): BuncargoIntegration<TAdds>;
	/**
	 * Transform the config: add apps, services, env, generated files. Pure, and
	 * runs before validation, so what it adds is validated like the rest.
	 * Buncargo always passes `ctx`; it is optional only for direct callers.
	 */
	config?(
		config: IntegrationConfig,
		ctx?: IntegrationConfigContext,
	): IntegrationConfig;
	/** Run beside the config's own hooks, after them. */
	hooks?: DevHooks<Record<string, ServiceConfig>, Record<string, AppConfig>>;
	/** Shown by `buncargo doctor`, run by `buncargo setup`; fast ones by `dev`. */
	setupChecks?: readonly SetupCheck[];
	/** Run by `dev` with the terminal, before anything starts (a login). */
	preflight?: readonly PreflightStep[];
	/** `buncargo <name> <command>` */
	commands?: Readonly<Record<string, IntegrationCommand>>;
	/** Labelled values for `buncargo env`, the run registry and BuncargoBar. */
	describe?(
		ctx: HookContext<Record<string, ServiceConfig>, Record<string, AppConfig>>,
	): Record<string, string>;
	/**
	 * Non-secret env vars exported to linked checkouts (`runs.json` `exports`).
	 * Called with the active run's selection, so an integration only exports
	 * endpoints whose app or service is actually running.
	 */
	exportEnv?(
		ctx: HookContext<Record<string, ServiceConfig>, Record<string, AppConfig>>,
	): Record<string, string> | undefined;
	/** Env this integration adds to one app's process, beneath the app's own `envVars`. */
	appEnv?(app: IntegrationAppContext): Record<string, string> | undefined;
	/**
	 * Runs right before one app spawns (first start, late-start, or respawn),
	 * inside that app's own startup node so setup for one app never blocks
	 * unrelated siblings or disables container/app overlap.
	 */
	beforeApp?(
		app: string,
		ctx: HookContext<Record<string, ServiceConfig>, Record<string, AppConfig>>,
		options?: { readonly respawn?: boolean },
	): void | Promise<void>;
	/**
	 * Runs right after an app passes its readiness check (and on every restart),
	 * before downstream `startAfter` waves and `seed.afterApps` proceed.
	 */
	onAppReady?(app: IntegrationAppReadyContext): void | Promise<void>;
	/** Extra Infisical secret scopes this integration fetches during startup (e.g. `functionsEnv`). */
	secretScopes?(ctx: {
		selectedApps: readonly string[];
		root?: string;
		defaults?: SecretsScopeInput | false;
	}): readonly SecretsScopeInput[];
	/** Fields merged into the app's run-registry entry (what BuncargoBar reads). */
	describeApp?(app: IntegrationAppContext): Record<string, unknown> | undefined;
	/** A hint shown next to the app in the startup banner. */
	bannerHint?(app: IntegrationAppContext): string | undefined;
	/**
	 * Containers another tool runs (the Supabase CLI), by stack key. Services
	 * with `external: { stack }` are provided by one.
	 */
	stacks?: Readonly<Record<string, IntegrationStack>>;
}

/**
 * A set of services a CLI starts and stops itself.
 *
 * Its containers must carry `com.docker.compose.project` set to
 * `externalStackProjectName` of the run's project name: that label is
 * how buncargo recognizes the ports they hold as its own.
 */
export interface IntegrationStack {
	/**
	 * Start it, idempotently: called on every start that selects one of its
	 * services, beside `compose up`, and expected to return once it is ready.
	 * `ctx.exec` runs commands in the checkout's env.
	 */
	up(
		ctx: HookContext<Record<string, ServiceConfig>, Record<string, AppConfig>>,
	): Promise<void>;
	/**
	 * The command that stops it, run from the checkout (or the home directory
	 * once the checkout is gone). Recorded in the run registry, so the sweep can
	 * run it without loading the config. Keeps data unless `removeVolumes`.
	 */
	down(input: {
		projectName: string;
		root: string;
		removeVolumes: boolean;
	}): readonly string[];
}
