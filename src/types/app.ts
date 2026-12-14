import type { ComputedPorts, ComputedUrls } from "./computed";
import type {
	EnvValues,
	EnvVarsBuilder,
	EnvVarsContext,
	OverlayEnvVarNames,
} from "./config";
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
	 * Address the app listens on, passed as `HOST` instead of `0.0.0.0`
	 * (`"127.0.0.1"` keeps it off the network). buncargo also dials it there:
	 * `<APP>_LOOPBACK_URL`, its localhost `<APP>_URL`, health checks and
	 * readiness. A server that reads no `HOST` takes it from the command:
	 * `next dev --hostname=$HOST`. `"127.0.0.1"`, `"0.0.0.0"` or `"::"`: the
	 * named-host proxy and Tailscale Serve reach an app on IPv4 loopback. Not
	 * for workers.
	 */
	host?: string;
	/** Health check endpoint path (e.g., '/api/health'). Set to false to skip readiness wait. */
	healthEndpoint?: string | false;
	/** Timeout for health check in milliseconds */
	healthTimeout?: number;
	/**
	 * Base ports this app's process listens on besides `port`, e.g. an emulator
	 * suite's. Moved by the checkout's offset like `port`, and claimed and
	 * probed with the checkout's block, so no other checkout lands on them.
	 * The app reads them as `base + portOffset`; they get no env vars or URLs.
	 */
	extraPorts?: readonly number[];
	/**
	 * How long the app gets to exit after SIGTERM before it is killed, in
	 * milliseconds: on stop, restart and `buncargo stop`. Raise it for a
	 * process that saves data on its way out. Default: 5000.
	 */
	stopGraceMs?: number;
	/**
	 * Also stop what the app started in process groups of its own when it
	 * stops or restarts: a CLI that runs its servers `detached`, which outlive
	 * its group and keep their ports (the Firebase emulators' JVMs). Recorded
	 * from when it is asked to stop, and stopped once it is down; one left by
	 * a process that died on its own is cleared from the app's `extraPorts`
	 * before the next spawn. Leave it off for a tool whose daemon is meant to
	 * outlive the app (Nx, Gradle). Default: false.
	 */
	stopDescendants?: boolean;
	/**
	 * Send the stop signal again once the app says it is stopping (see
	 * {@link AppStopAgain}): for a CLI that skips a long clean shutdown on a
	 * second signal (the Firebase emulators wait up to a minute for queued
	 * function calls). `stopGraceMs` stays the limit before SIGKILL.
	 */
	stopAgain?: AppStopAgain;
	/**
	 * The app keeps its data only in memory, like an emulator without
	 * persistence, so a restart empties it. When it is in `seed.afterApps`,
	 * `buncargo dev` reruns the seed once a restart of it is ready (never
	 * after its first start, which the run's own seed covers). Default: false.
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
	 * Also selects them, like `requiredApps`. Holds in every mode, not just
	 * the `--expose` waves.
	 */
	startAfter?: readonly string[];
	/**
	 * Values to pick out of this app's output (stdout and stderr, ANSI and
	 * box-drawing stripped), by name. See {@link CaptureConfig}.
	 */
	captures?: Readonly<Record<string, CaptureConfig>>;
	/**
	 * Steps of this app's start worth reporting, picked out of its output
	 * line by line (see {@link AppMilestone}): recorded on its row in the run
	 * registry, shown by `buncargo status`, printed as they happen by
	 * `buncargo restart --wait`, and waited for by `buncargo wait --step`.
	 */
	milestones?: readonly AppMilestone[];
	/**
	 * Paths to request once the app is ready, one after another and in the
	 * background, so a dev server that compiles a page on its first request
	 * (`next dev`) has compiled them before anyone opens one: `["/login"]` or
	 * `[{ path: "/login", timing: "immediate" }, "/dashboard"]`.
	 * Never delays the app's readiness or `dev --detach`, never fails the
	 * app, and runs again after each restart. Requested over loopback; each
	 * answer is a step on the app's row ("warmed /login in 11.2s"), and
	 * `buncargo wait --app=<app> --warmed` returns once every path has one.
	 * An HTML request compiles a server route and the app shell: a client-side
	 * route's chunks compile only when a browser loads them.
	 */
	warm?: readonly AppWarmPath[];
	/**
	 * When `warm` requests run relative to startup seeding.
	 * Default: `"after-seed"` when the run has an overlapping or post-app seed
	 * (`seed.afterApps` or `seed.beforeApps: false`), so warming does not
	 * compete with the seeder for a cold dev server; `"immediate"` runs as soon
	 * as the app is ready. Individual entries in `warm` may override this via
	 * `{ path, timing }`. Ignored on later restarts, which warm immediately.
	 */
	warmTiming?: "immediate" | "after-seed";
	/**
	 * Acquire a machine-wide warm slot (`~/.buncargo/warm-slots/`,
	 * `BUNCARGO_WARM_SLOTS`) while warming this app's paths, preventing many
	 * concurrent worktrees from compiling heavy dev servers simultaneously
	 * without blocking `tsc`/`bun test` check slots. Default: false.
	 */
	warmSlot?: boolean;
	/**
	 * Restart this app when one of these values changes after it started:
	 * `captured.<name>`, `publicUrls.<app>`, or `links.<alias>`.
	 */
	restartOn?: readonly string[];
	/**
	 * The app is ready once its output matches this, instead of when its
	 * `healthEndpoint` answers: for a process with nothing to ask over HTTP,
	 * e.g. Expo's `/Logs for your project/` or a worker's "connected" line.
	 * Matched on each process, so a restart waits for it again. Times out
	 * after `healthTimeout`.
	 */
	readyWhen?: RegExp;
	/**
	 * Restart this app with a fresh process when one of these paths changes,
	 * instead of the command's own `--watch` (see {@link AppWatchConfig}).
	 * `buncargo dev --no-watch` turns it off.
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
	 * skips the app when it is `essential: false` and refuses otherwise,
	 * naming the holder's checkout; `--takeover` (or `y` at the prompt) stops
	 * the holder's app and takes the lease.
	 */
	exclusive?: string;
	/**
	 * Path people actually start at, e.g. `/app/` when `/` is a marketing
	 * 404. Added to what `open`, `url`, the banner and BuncargoBar show; the
	 * app's URL env vars stay origins.
	 */
	entryPath?: string;
	/**
	 * Optional Next.js dev runtime hooks attached by `nextApp()` (cross-worktree
	 * Turbopack cache seeding, tracked `next-env.d.ts` guard, and Next MCP
	 * `compile_route` hints).
	 */
	nextDev?: {
		turbopackCache?: boolean;
		preserveNextEnv?: boolean;
		adapterPath?: string;
		routeHints?: boolean;
	};
	/** Constant env vars injected only into this app's own processes */
	staticEnv?: TStatic;
	/**
	 * Fetch this app's Infisical secrets once, in buncargo, and inject them.
	 * Pass one scope or an array of scopes layered in order (later scopes win).
	 * Merged below the developer's own environment and below computed env vars.
	 * Set false to skip this app, including startup prefetch.
	 */
	secrets?: SecretsScopeInput | false;
	/** Own the TTY (stdin) with `--no-tui`. Only one app may be interactive. Ignored by the TUI. */
	interactive?: boolean;
	/**
	 * Whether the run ends when this app exits. Default: true. With `false` the
	 * other apps keep going: the app shows as stopped with its exit code, and
	 * `r` in the TUI (or `buncargo restart <app>`) starts it again. It never
	 * holds startup up: it is health-checked on the side.
	 */
	essential?: boolean;
	/**
	 * Single keys that open one of this app's captured URLs, shown in the TUI
	 * footer once the capture has a value (`buncargo open <app> <capture>` does
	 * the same from anywhere). Keys must be unique and not one of buncargo's
	 * (`o e r l q j k`).
	 */
	actions?: readonly AppAction[];
	/** Start this app after public tunnels are open so env sees *_PUBLIC_URL. */
	needsPublicUrls?: boolean;
	/**
	 * Dev-only HTML route script overlay served through `hostsd` (`.localhost`).
	 * Injects `/__buncargo/overlay.js` into matching `GET` `text/html` responses
	 * without editing app code. Leaves non-matching paths, non-HTML responses,
	 * WebSocket upgrades, and loopback URLs untouched.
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
 * SIGTERM again `afterMs` later if the app still runs. Read from the output of
 * every process buncargo spawned, whoever sent the first signal (`stop`,
 * `stop <app>`, `restart`, Ctrl-C, the idle stop, `--takeover`), so the
 * pattern should be a line the app prints only on its way out.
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
 * One step of an app's start, recognized in its output: `{ pattern:
 * /Compiled in (\S+)/, text: (m) => `compiled in ${m[1]}` }`. Matched
 * against each complete line (ANSI and box-drawing stripped), on every
 * process, every time it matches.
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
 * One value to capture from an app's output.
 *
 * `publicUrl` sets `publicUrls.<app>` / `<APP>_PUBLIC_URL`, exactly like a
 * tunnel URL (normalized to its origin). `value` is `captured.<name>` in hooks,
 * `envVars`, generated files and `buncargo env --get captured.<name>`. `event`
 * only fires `onCapture`. Every kind fires `onCapture` and lands in the run
 * registry, unless it is `secret`.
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
	 * Keep the value in this run's environment only (`env`, `captured.<name>`
	 * in hooks and generated files): never in the run registry, so neither
	 * BuncargoBar nor another process's `buncargo env` sees it, and never
	 * shown under its `label`. For a credential such as a webhook signing
	 * secret.
	 */
	secret?: boolean;
}

/**
 * Where an app's secrets live in Infisical.
 *
 * Declared per app; `secrets` at the config level supplies the fields every
 * app shares. Buncargo fetches each distinct scope once per dev run and hands
 * the values to the child processes, so the apps' own loaders never spawn the
 * Infisical CLI, which hangs when several run at once.
 */
export interface SecretsScopeConfig {
	/** Infisical project id. Defaults to `workspaceId` in `<root>/.infisical.json` when present. */
	projectId?: string;
	/**
	 * Infisical organization the project belongs to. A CLI session is scoped
	 * to it per fetch, so projects in different organizations run side by side
	 * without `infisical switch`. Unset: the session's own organization, and
	 * when that one is refused the project, whichever other organization of
	 * the login can read it.
	 */
	organizationId?: string;
	/** Environment slug. Default: `SECRETS_ENV`, else `"dev"`. */
	environment?: string;
	/** Infisical origin. Default: `https://eu.infisical.com`, like hanzio. */
	siteUrl?: string;
	/** Folder, matching the app's own secret path. Default: `"/"`. */
	path?: string;
	/**
	 * Inject only keys matching these exact names or glob patterns (`*`, `?`).
	 * A key someone adds to the shared Infisical environment then reaches no
	 * checkout until it matches an entry here.
	 */
	only?: readonly string[];
	/**
	 * Never inject keys matching these exact names or glob patterns (`*`, `?`),
	 * such as `FB_PRIVATE_KEY_*` or a mail provider's key that sends real mail.
	 */
	exclude?: readonly string[];
	/**
	 * Keys that must be present after the fetch. A missing one stops the app
	 * before it spawns, naming the key, instead of the app crashing on it.
	 */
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

/**
 * The `staticEnv` object a service or app declared.
 *
 * Widens to {@link EnvValues} when nothing was declared, which
 * {@link OverlayEnvVarNames} then reads as "no extra keys".
 */
export type DeclaredStaticEnv<T> = "staticEnv" extends keyof T
	? NonNullable<T["staticEnv"]>
	: EnvValues;

/**
 * The object an app's own `envVars` builder returns.
 *
 * Widens to {@link EnvValues} when the app declares no builder or the builder's
 * return was already erased, so callers get "no extra keys" rather than an error.
 */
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

/**
 * `never` for each key of `T` no app takes. `TApps` is inferred from the
 * literal, so a misspelt key (`healthEndpont`) would otherwise become part of
 * the app's type and pass silently.
 */
type NoUnknownAppKeys<T> = {
	[P in Exclude<keyof T, AppKey>]: never;
};

/**
 * `TApps` with every position that names a service or app key narrowed to this
 * config's own keys, plus the keys its integrations add (`TAddedServices`,
 * `TAddedApps`).
 *
 * The `envVars` parameters are spelled out with `NoInfer` rather than reused
 * from {@link EnvVarsBuilder}: a builder that reads `ports.web` would otherwise
 * make `TApps` an inference target from inside the very object it is inferred
 * from, and TypeScript resolves that circularity by falling back to the
 * `Record<string, AppConfig>` constraint, which loses every app key. The return
 * type is carried over from the app's own declaration so `buildAppEnvVars` can
 * see it.
 *
 * The `never` branch keeps the no-apps instantiation (`Record<string, never>`)
 * assignable to `Record<string, AppConfig>`; rewriting `never` would otherwise
 * drop the required `port` / `devCommand` members.
 */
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
