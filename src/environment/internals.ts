import type { CapturedValue } from "../core/process/output-capture";
import type {
	AnyApps,
	AnyDevEnvironment,
	AnyServices,
	ResolvedDevConfig,
} from "../types";
import type { DevEnvContext } from "./context";
import type { DevEnvVarsApi } from "./env-vars";
import type { DevLifecycleApi } from "./lifecycle";
import type { AppPipeline } from "./pipeline";
import type { StatusOutput } from "./status-output";

/**
 * What `buncargo dev` and the commands drive that a library user does not:
 * the start's phases one at a time, and the plumbing around them. Kept off
 * `DevEnvironment`, so the public type is what a script can rely on.
 */
export interface EnvironmentInternals
	extends
		AppPipeline,
		Pick<DevLifecycleApi, "prepare" | "secretsSession" | "teardownFailedBoot">,
		Pick<DevEnvVarsApi, "exportedEnv" | "startTaskEgressGuard">,
		Pick<
			DevEnvContext,
			| "adoptLivePorts"
			| "composeModel"
			| "ensureComposeFile"
			| "inspectLinks"
			| "planPortOffset"
			| "setNamedHostsActive"
		> {
	/**
	 * Where the run says a service's container stopping or recovering, and
	 * the watchdog failing to start. Default: stderr.
	 */
	notify(report: (message: string, problem: boolean) => void): void;
	/** Where its progress, and its own commands' output, go. Default: the terminal. */
	reportTo(output: StatusOutput): void;
	/** Render every generated file; returns the paths whose content changed. */
	renderGeneratedFiles(): string[];
	/**
	 * What `spawn()` does with a value an app printed: `captured` or
	 * `publicUrls`, `onCapture` hooks, generated files. Returns what changed.
	 */
	recordCapture(
		app: string,
		captured: CapturedValue,
	): Promise<readonly string[]>;
	/**
	 * The resolved config, the active profile and integrations applied:
	 * `seed`, `tasks`, `links`, `egressGuard`, `setupChecks`, `preflight`.
	 */
	readonly config: ResolvedDevConfig<AnyServices, AnyApps>;
	/** Active profile name when explicitly selected (undefined for default/none). */
	readonly activeProfile?: string;
	/** Set when the active profile restricts the config to a subset of apps. */
	readonly activeApps?: ReadonlySet<string>;
	/** Rebuild this environment with a named profile's `env`/`secrets` applied. */
	withProfile(profile: string): AnyDevEnvironment;
	/** Rebuild this environment with an explicit app selection overriding profile `activeApps`. */
	withOnlyApps(onlyApps: readonly string[]): AnyDevEnvironment;
}

const internals = new WeakMap<object, EnvironmentInternals>();

/** Attach an environment's internals; `createDevEnvironment` does it for each one. */
export function registerInternals(
	env: object,
	surface: EnvironmentInternals,
): void {
	internals.set(env, surface);
}

/** The internals of an environment `createDevEnvironment` made. */
export function internalsOf(env: object): EnvironmentInternals {
	const surface = internals.get(env);
	if (!surface) {
		throw new Error(
			"This environment was not made by createDevEnvironment(); buncargo cannot drive it.",
		);
	}

	return surface;
}
