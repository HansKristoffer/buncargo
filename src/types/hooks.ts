import type { AppConfig, SecretsScopeInput } from "./app";
import type {
	ComputedLoopbackUrls,
	ComputedPorts,
	ComputedPublicUrls,
	ComputedUrls,
} from "./computed";
import type { PortAllocationMode } from "./config";
import type { LinkConfig, ResolvedLinks } from "./links";
import type { ServiceConfig } from "./service";

/** Execution options for the exec helper. */
export interface ExecOptions {
	/** Select an app overlay and its default working directory. */
	app?: string;
	/**
	 * Infisical scope (or layered scopes) to inject, beneath everything else.
	 * Default: the app's `secrets`, else the config-level `secrets`. `false`
	 * injects none.
	 */
	secrets?: SecretsScopeInput | false;
	/** Cancel the command and terminate its owned process group. */
	signal?: AbortSignal;
	/** Maximum execution time. Startup commands default to ten minutes; standalone exec has no default. */
	timeoutMs?: number;
	/** Grace before escalating termination. */
	killGraceMs?: number;
	/** Maximum combined stdout/stderr bytes before cancelling the process. */
	maxBufferBytes?: number;
	/** Working directory relative to monorepo root */
	cwd?: string;
	/** Print output to console */
	verbose?: boolean;
	/** Stream verbose output with this name as a prefix. */
	outputPrefix?: string;
	/** Environment variables to add */
	env?: Record<string, string>;
	/** Throw on non-zero exit code (default: true) */
	throwOnError?: boolean;
}

/** Result of a command run through `exec`/`execAsync`. */
export interface ExecResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

/** Context passed to hooks for executing commands and accessing environment. */
export interface HookContext<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
	TLinks extends Record<string, LinkConfig> = Record<string, LinkConfig>,
> {
	/** Selected names for this operation; requiredApps/Compose dependencies are expanded. */
	selectedApps?: readonly Extract<keyof TApps, string>[];
	selectedServices?: readonly Extract<keyof TServices, string>[];
	/** Cancellation for this startup operation; pass it to custom I/O. */
	signal?: AbortSignal;
	/** Project name (with suffix if applicable) */
	projectName: string;
	/** Computed ports for all services and apps */
	ports: ComputedPorts<TServices, TApps>;
	/** Computed URLs for all services and apps */
	urls: ComputedUrls<TServices, TApps>;
	/** `http://localhost:<port>` URLs, never rewritten by named hosts */
	loopbackUrls: ComputedLoopbackUrls<TServices, TApps>;
	/** Public tunnel URLs for exposed services/apps (when active) */
	publicUrls: ComputedPublicUrls<TServices, TApps>;
	/** Execute a shell command with environment variables set */
	exec: (
		cmd: string | readonly string[],
		options?: ExecOptions,
	) => Promise<ExecResult>;
	/** Path to monorepo root */
	root: string;
	/** Whether running in CI environment */
	isCI: boolean;
	/** Port offset applied to all ports */
	portOffset: number;
	/** Active port allocation mode (`"offset"` or `"slab"`). */
	readonly portMode: PortAllocationMode;
	/**
	 * Computed non-secret shared environment variables (`buildEnvVars()`),
	 * evaluated lazily on access so hooks and `seed.check` can read service and
	 * integration endpoints (e.g. `FIRESTORE_EMULATOR_HOST`) without spawning a
	 * shell subprocess.
	 */
	readonly env: Readonly<Record<string, string>>;
	/**
	 * Each app's allocated `extraPorts` (e.g. emulator suite ports), keyed by
	 * app name, evaluated lazily from `ports` and `portMode`.
	 */
	readonly extraPorts: Readonly<Record<string, readonly number[]>>;
	/** Local IP address for mobile connectivity */
	localIp: string;
	/** Values apps printed, by capture name (see `AppConfig.captures`). Empty until captured. */
	captured: Readonly<Record<string, string>>;
	/** Live state of linked repos declared under `links`, by alias. */
	links: ResolvedLinks<TLinks>;
	/** Set when the active profile restricts the run to a subset of apps. */
	activeApps?: ReadonlySet<string>;
	/** Resolved config-level Infisical secrets (after active profile overrides). */
	secrets?: SecretsScopeInput | false;
	/**
	 * The run's egress proxy (`http://127.0.0.1:<port>`), while it is up.
	 * Chosen per run, so a file that has to point at it is written from here.
	 */
	readonly egressProxyUrl?: string;
	/**
	 * The variables that point `app` at the run's egress proxy (`HTTP_PROXY`,
	 * `HTTPS_PROXY`, `NO_PROXY`, `NODE_USE_ENV_PROXY`, …), as its process gets
	 * them, or `undefined` when the guard does not cover `app` or no proxy is
	 * up. Buncargo always sets it; it is optional only for direct callers.
	 */
	egressEnv?(app: string): Record<string, string> | undefined;
}

/** A value an app printed that matched one of its `captures`. */
export interface CaptureEvent {
	/** The app whose output matched. */
	app: string;
	/** The key in its `captures`. */
	name: string;
	value: string;
}

/** Lifecycle hooks for customizing the dev environment. */
export interface DevHooks<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
	TLinks extends Record<string, LinkConfig> = Record<string, LinkConfig>,
> {
	/** After database readiness and before automatic/custom migrations. Skipped in containers-only mode. */
	beforeMigrations?: (
		ctx: HookContext<TServices, TApps, TLinks>,
	) => Promise<void>;
	/** After every container is healthy and migrations have run, before the seed and the apps. */
	afterContainersReady?: (
		ctx: HookContext<TServices, TApps, TLinks>,
	) => Promise<void>;
	/** Called before starting dev servers */
	beforeServers?: (ctx: HookContext<TServices, TApps, TLinks>) => Promise<void>;
	/** Called after dev servers are ready */
	afterServers?: (ctx: HookContext<TServices, TApps, TLinks>) => Promise<void>;
	/** Called when a dev server session ends (or before `stop()`), for ephemeral cleanup. */
	afterServersStop?: (
		ctx: HookContext<TServices, TApps, TLinks>,
	) => Promise<void>;
	/** Called before stopping the environment */
	beforeStop?: (ctx: HookContext<TServices, TApps, TLinks>) => Promise<void>;
	/** An app printed a value one of its `captures` matched (every `as`). */
	onCapture?: (
		event: CaptureEvent,
		ctx: HookContext<TServices, TApps, TLinks>,
	) => void | Promise<void>;
}
