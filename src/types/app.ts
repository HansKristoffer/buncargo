import type { ComputedPorts, ComputedUrls } from "./computed";
import type { EnvValues, EnvVarsContext } from "./config";
import type { LinkConfig } from "./links";
import type { ServiceConfig } from "./service";

/** Configuration for an application (e.g., api, web). */
export interface AppOptions<TStatic extends EnvValues = EnvValues> {
	/** Eligible for a public tunnel with `dev --expose`. */
	expose?: boolean;
	/** Protocol for recipient sharing; apps default to HTTP, presets infer it, custom services default to TCP. */
	exposeProtocol?: "http" | "tcp";
	/** Command to start the dev server. Set to false to reserve/tunnel the port without starting a process. */
	devCommand: string | false;
	/** Command to start the production server. */
	prodCommand?: string;
	/** Command to build for production. */
	buildCommand?: string;
	/** Working directory relative to monorepo root */
	cwd?: string;
	/**
	 * Address the app listens on, passed as `HOST` instead of `0.0.0.0`;
	 * buncargo also dials it there. `"127.0.0.1"` keeps it off the network. A
	 * server that reads no `HOST` takes it from the command: `next dev
	 * --hostname=$HOST`. One of `"127.0.0.1"`, `"0.0.0.0"` or `"::"`.
	 */
	host?: string;
	/** Health check endpoint path (e.g., '/api/health'). Set to false to skip readiness wait. */
	healthEndpoint?: string | false;
	/** Timeout for health check in milliseconds */
	healthTimeout?: number;
	/**
	 * Base ports this app's process listens on besides `port`, e.g. an emulator
	 * suite's. Moved by the checkout's offset like `port`; the app reads them
	 * as `base + portOffset`, and they get no env vars or URLs.
	 */
	extraPorts?: readonly number[];
	/**
	 * Milliseconds from SIGTERM to SIGKILL. Raise it for a process that saves
	 * data on its way out. Default: 5000.
	 */
	stopGraceMs?: number;
	/**
	 * Also stop what the app started in process groups of its own (the Firebase
	 * emulators' JVMs), which would outlive it and keep their ports. Leave it
	 * off for a tool whose daemon is meant to outlive the app (Nx, Gradle).
	 * Default: false.
	 */
	stopDescendants?: boolean;
	/**
	 * Send the stop signal again once the app says it is stopping, for a CLI
	 * that skips a long clean shutdown on a second signal. `stopGraceMs` stays
	 * the limit before SIGKILL.
	 */
	stopAgain?: AppStopAgain;
	/**
	 * A restart empties the app's data, like an emulator without persistence.
	 * When it is in `seed.afterApps`, `buncargo dev` reruns the seed after each
	 * restart. Default: false.
	 */
	ephemeralData?: boolean;
	/** Service keys that must be running when this app starts */
	requiredServices?: readonly string[];
	/**
	 * App keys that must also start when this app starts. Selection only: they
	 * start in the same wave, not first. Use `startAfter` for ordering.
	 */
	requiredApps?: readonly string[];
	/**
	 * Spawn only once these apps are healthy (a worker: spawned and alive).
	 * Also selects them, like `requiredApps`.
	 */
	startAfter?: readonly string[];
	/**
	 * Values to pick out of this app's output (stdout and stderr, ANSI and
	 * box-drawing stripped), by name. See {@link CaptureConfig}.
	 */
	captures?: Readonly<Record<string, CaptureConfig>>;
	/**
	 * Steps of this app's start worth reporting, picked out of its output:
	 * shown by `buncargo status` and `restart --wait`, and waited for by
	 * `buncargo wait --step`.
	 */
	milestones?: readonly AppMilestone[];
	/**
	 * Paths to request in the background once the app is ready, so a dev server
	 * that compiles on the first request has done so before anyone opens one:
	 * `["/login", { path: "/dashboard", timing: "immediate" }]`. Runs again
	 * after each restart and never delays readiness or fails the app. A
	 * client-side route's chunks still compile only when a browser loads them.
	 */
	warm?: readonly AppWarmPath[];
	/**
	 * When `warm` requests run at startup. Default: `"after-seed"` when the seed
	 * runs beside or after the apps, so warming does not compete with it, else
	 * `"immediate"`. Restarts always warm immediately.
	 */
	warmTiming?: "immediate" | "after-seed";
	/**
	 * Take a machine-wide slot (`BUNCARGO_WARM_SLOTS`) while warming, so many
	 * worktrees do not compile heavy dev servers at once. Default: false.
	 */
	warmSlot?: boolean;
	/**
	 * Restart this app when one of these values changes after it started:
	 * `captured.<name>`, `publicUrls.<app>`, or `links.<alias>`.
	 */
	restartOn?: readonly string[];
	/**
	 * The app is ready once its output matches this, instead of when its
	 * `healthEndpoint` answers: for Expo's `/Logs for your project/` or a
	 * worker's "connected" line. Times out after `healthTimeout`.
	 */
	readyWhen?: RegExp;
	/**
	 * Restart this app when one of these paths changes, instead of the
	 * command's own `--watch`. `buncargo dev --no-watch` turns it off.
	 */
	watch?: AppWatchConfig;
	/**
	 * A command run to completion before `devCommand` starts, e.g. a one-off
	 * build whose output the watcher and other tools need to exist.
	 */
	prebuild?: string;
	/**
	 * A resource only one run on the machine may use at a time, e.g.
	 * `"shopify-app:<client_id>"`. While another run holds it, a second run
	 * skips the app when it is `essential: false` and refuses otherwise;
	 * `--takeover` stops the holder's app.
	 */
	exclusive?: string;
	/**
	 * Path people actually start at, e.g. `/app/` when `/` is a marketing
	 * 404. Added to what `open`, `url`, the banner and BuncargoBar show; the
	 * app's URL env vars stay origins.
	 */
	entryPath?: string;
	/** Next.js dev hooks, set by `nextApp()`. */
	nextDev?: {
		turbopackCache?: boolean;
		preserveNextEnv?: boolean;
		adapterPath?: string;
		routeHints?: boolean;
	};
	/** Constant env vars injected only into this app's own processes */
	staticEnv?: TStatic;
	/**
	 * This app's Infisical secrets, fetched once by buncargo: one scope, or
	 * several layered in order (later scopes win). Merged below the developer's
	 * own environment and computed env vars. `false` skips this app.
	 */
	secrets?: SecretsScopeInput | false;
	/** Own the TTY (stdin) with `--no-tui`. Only one app may be interactive. Ignored by the TUI. */
	interactive?: boolean;
	/**
	 * Whether the run ends when this app exits. Default: true. With `false` the
	 * other apps keep going, startup never waits for it, and `buncargo restart
	 * <app>` starts it again.
	 */
	essential?: boolean;
	/**
	 * Single keys that open one of this app's captured URLs in the TUI, once the
	 * capture has a value. Unique, and none of buncargo's own (`o e r l q j k`).
	 */
	actions?: readonly AppAction[];
	/** Start this app after public tunnels are open so env sees *_PUBLIC_URL. */
	needsPublicUrls?: boolean;
	/**
	 * Dev-only script injected into matching HTML responses on the app's named
	 * `.localhost` host, without editing app code. Loopback URLs are untouched.
	 */
	overlay?: AppOverlayConfig | readonly AppOverlayConfig[];
	/** Computed env vars injected only into this app's own processes */
	envVars?: (...args: never[]) => EnvValues;
}

/** One route to warm after an app is ready, optionally overriding `warmTiming`. */
interface AppWarmEntry {
	readonly path: string;
	readonly timing?: "immediate" | "after-seed";
}

/** A path string or `{ path, timing? }` entry in {@link AppOptions.warm}. */
export type AppWarmPath = string | AppWarmEntry;

/** See {@link AppOptions.overlay}. */
export interface AppOverlayConfig {
	/**
	 * URL pathnames to inject into (e.g. `["/login", "/auth/*"]`).
	 * Exact paths match that pathname; a trailing `/*` matches the prefix and
	 * any subpath under it.
	 */
	paths: readonly string[];
	/** Local JS file to serve same-origin at `/__buncargo/overlay.js` (absolute, or relative to checkout root). */
	script: string;
}

/** See {@link AppOptions.watch}. */
export interface AppWatchConfig {
	/** Files or directories, relative to the app's `cwd`, watched recursively. */
	paths: readonly string[];
	/**
	 * Globs (relative to the app's `cwd`) whose changes are ignored, on top of
	 * `node_modules`, `.git` and `.buncargo`.
	 */
	ignore?: readonly string[];
	/** Changes this close together restart once. Default: 50 ms. */
	debounceMs?: number;
}

/** A key that opens a captured URL: `{ key: "p", label: "open preview", open: "previewUrl" }`. */
interface AppAction {
	/** One character. */
	key: string;
	label: string;
	/** The name of one of this app's `captures`. */
	open: string;
}

/**
 * When the app prints a line matching `pattern`, its process group gets
 * SIGTERM again `afterMs` later if the app still runs. Every line of its
 * output counts, so the pattern should be one printed only on its way out.
 */
export interface AppStopAgain {
	pattern: RegExp;
	/**
	 * How long the clean shutdown gets after the line before the second
	 * signal, in milliseconds. Keep it above any window in which the app
	 * ignores a repeated signal (firebase-tools: 100 ms). Default: 2000.
	 */
	afterMs?: number;
}

/**
 * One step of an app's start, matched against each complete line of its
 * output: `{ pattern: /Compiled in (\S+)/, text: (m) => `compiled in ${m[1]}` }`.
 */
export interface AppMilestone {
	pattern: RegExp;
	/** What to report: fixed, or built from the match. */
	text: string | ((match: RegExpExecArray) => string);
	/**
	 * A step that went wrong (a reload that failed): recorded as `failed`,
	 * and it ends a `buncargo wait --step` that has not matched yet.
	 */
	failed?: boolean;
}

/**
 * One value to capture from an app's output. `publicUrl` sets
 * `publicUrls.<app>` / `<APP>_PUBLIC_URL` like a tunnel URL, `value` is
 * `captured.<name>` in hooks, `envVars` and generated files, `event` only fires
 * `onCapture` (as every kind does).
 */
export interface CaptureConfig {
	/** The first capture group is the value; without one, the whole match. */
	pattern: RegExp;
	as: "publicUrl" | "value" | "event";
	/**
	 * Show the value under this label in `buncargo env`, `buncargo url` / `open`,
	 * the run registry and BuncargoBar.
	 */
	label?: string;
	/** Also set this env var to the value, beneath the config's own `env`. */
	env?: string;
	/**
	 * Keep the value in this run's environment only: never in the run registry,
	 * BuncargoBar or another process's `buncargo env`, and never shown under its
	 * `label`. For a credential such as a webhook signing secret.
	 */
	secret?: boolean;
}

/**
 * Where an app's secrets live in Infisical. Fields left out come from the
 * config-level `secrets`.
 */
export interface SecretsScopeConfig {
	/** Infisical project id. Defaults to `workspaceId` in `<root>/.infisical.json` when present. */
	projectId?: string;
	/**
	 * Infisical organization the project belongs to, so projects of different
	 * organizations work side by side without `infisical switch`. Default: the
	 * session's own, else another of the login that can read the project.
	 */
	organizationId?: string;
	/** Environment slug. Default: `SECRETS_ENV`, else `"dev"`. */
	environment?: string;
	/** Infisical origin. Default: `https://eu.infisical.com`, like hanzio. */
	siteUrl?: string;
	/** Folder, matching the app's own secret path. Default: `"/"`. */
	path?: string;
	/** Inject only keys matching these exact names or globs (`*`, `?`). */
	only?: readonly string[];
	/** Never inject keys matching these exact names or globs (`*`, `?`), such as `FB_PRIVATE_KEY_*`. */
	exclude?: readonly string[];
	/** Keys that must be present after the fetch. A missing one stops the app before it spawns. */
	required?: readonly string[];
}

/** One Infisical scope, or several layered in order (later scopes win). */
export type SecretsScopeInput =
	SecretsScopeConfig | readonly SecretsScopeConfig[];

/** What reading an app's secrets scope needs: a resolved app or one as written. */
export interface SecretsHolder {
	secrets?: SecretsScopeInput | false;
}

/** A long-running owned process. Readiness means spawned and still alive. */
export type WorkerAppConfig<TStatic extends EnvValues = EnvValues> =
	AppOptions<TStatic> & {
		kind: "worker";
		devCommand: string;
		port?: never;
		host?: never;
		extraPorts?: never;
		expose?: never;
		healthEndpoint?: never;
		warm?: never;
		warmTiming?: never;
		warmSlot?: never;
		overlay?: never;
	};
export type AppConfig<TStatic extends EnvValues = EnvValues> =
	| (AppOptions<TStatic> & { kind?: "server"; port: number })
	| WorkerAppConfig<TStatic>;

export interface ExpoAppOptions {
	/** Deep-link scheme of the development build. Default: `scheme` in app.json, else `exp+<slug>`. */
	scheme?: string;
	/** Simulator each checkout's device is cloned from. Default: the one last used in Simulator.app. */
	simulator?: string;
}

/** The `staticEnv` a service or app declared; {@link EnvValues} (no extra keys) when none. */
export type DeclaredStaticEnv<T> = "staticEnv" extends keyof T
	? NonNullable<T["staticEnv"]>
	: EnvValues;

/** What an app's own `envVars` builder returns; {@link EnvValues} (no extra keys) when there is none. */
export type DeclaredAppEnvVars<TApp> = "envVars" extends keyof TApp
	? NonNullable<TApp["envVars"]> extends (...args: never[]) => infer TReturn
		? [TReturn] extends [EnvValues]
			? TReturn
			: EnvValues
		: EnvValues
	: EnvValues;

/** An app definition without the keys {@link TypedAppDefinitions} narrows. */
type AppDefinitionBase<T extends AppConfig> = T extends AppConfig
	? Omit<T, "requiredServices" | "requiredApps" | "envVars">
	: never;

/** Every key an app definition may set. */
type AppKey = keyof AppOptions | "kind" | "port";

// `TApps` is inferred from the literal, so a misspelt key (`healthEndpont`)
// would otherwise become part of the app's type and pass silently.
type NoUnknownAppKeys<T> = {
	[P in Exclude<keyof T, AppKey>]: never;
};

/** `TApps` with every service and app name narrowed to the keys the config and its integrations declare. */
// `envVars` is spelled out with `NoInfer`: a builder reading `ports.web` would
// otherwise make `TApps` an inference target inside itself, and every app key
// is lost to the `Record<string, AppConfig>` constraint. The `never` branch
// keeps the no-apps instantiation assignable to `Record<string, AppConfig>`.
export type TypedAppDefinitions<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
	TAddedServices extends string = never,
	TAddedApps extends string = never,
	TLinks extends Record<string, LinkConfig> = Record<string, LinkConfig>,
> = {
	[K in keyof TApps]: [TApps[K]] extends [never]
		? TApps[K]
		: AppDefinitionBase<TApps[K]> &
				NoUnknownAppKeys<TApps[K]> & {
					requiredServices?: readonly (
						Extract<keyof TServices, string> | TAddedServices
					)[];
					requiredApps?: readonly (Extract<keyof TApps, string> | TAddedApps)[];
					startAfter?: readonly (Extract<keyof TApps, string> | TAddedApps)[];
					envVars?: (
						ports: NoInfer<
							ComputedPorts<TServices, TypedAppDefinitions<TServices, TApps>>
						>,
						urls: NoInfer<
							ComputedUrls<TServices, TypedAppDefinitions<TServices, TApps>>
						>,
						ctx: NoInfer<
							EnvVarsContext<
								TServices,
								TypedAppDefinitions<TServices, TApps>,
								TLinks
							>
						>,
					) => DeclaredAppEnvVars<TApps[K]>;
				};
};
