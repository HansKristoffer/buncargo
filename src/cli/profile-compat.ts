import { isRecord } from "hanzio";
import {
	describeUnknownProfile,
	resolveConfig,
	selectActiveProfile,
} from "../config";
import { applyProfileIntegrations } from "../config/integrations";
import { startableApps } from "../core/process/dev-servers";
import type { RunEntry } from "../core/run-registry";
import {
	REGISTRY_FALLBACK_MS,
	watchCheckoutRuns,
} from "../core/run-registry-watch";
import { cliName } from "../core/runtime-flags";
import { evaluateConfigExport, resolveConfigLocation } from "../loader";
import { assertOnlyAppNames, planStart } from "../planning";
import type { AnyProfileConfig, IntegrationConfig } from "../types";
import { pollRuns, seedWaitVerdict } from "./commands/wait";
import { warmWaitState } from "./dev-detach";
import { CliError } from "./errors";
import { describeSeedFailure, type RunFailure } from "./run-failure";

const RUNTIME_PROFILE_FIELDS = [
	"env",
	"secrets",
	"links",
	"egressGuard",
	"integrations",
	"tasks",
] as const;

/** Structural equality for profile option values (handles functions and nested records). */
function sameProfileValue(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a === "function" && typeof b === "function") {
		return a.toString() === b.toString();
	}
	if (Array.isArray(a) && Array.isArray(b)) {
		return (
			a.length === b.length &&
			a.every((item, index) => sameProfileValue(item, b[index]))
		);
	}
	if (isRecord(a) && isRecord(b)) {
		const aKeys = Object.keys(a).filter((key) => a[key] !== undefined);
		const bKeys = Object.keys(b).filter((key) => b[key] !== undefined);
		if (aKeys.length !== bKeys.length) return false;
		return aKeys.every(
			(key) => Object.hasOwn(b, key) && sameProfileValue(a[key], b[key]),
		);
	}
	return false;
}

/**
 * Whether switching from `activeProfileName` to `requestedProfileName` on a
 * live supervisor is purely additive (only changes selected apps) or changes
 * env/secrets/links/egressGuard/integrations/tasks and therefore requires a
 * fresh run.
 */
export function checkProfileCompatibility(
	profiles: Readonly<Record<string, AnyProfileConfig>> | undefined,
	activeProfileName: string | undefined,
	requestedProfileName: string | undefined,
): { compatible: true } | { compatible: false; diffFields: string[] } {
	if (activeProfileName === requestedProfileName) return { compatible: true };

	const active = selectActiveProfile(profiles, activeProfileName);
	const requested = selectActiveProfile(profiles, requestedProfileName);
	if (active === requested) return { compatible: true };

	const diffFields: string[] = [];
	for (const field of RUNTIME_PROFILE_FIELDS) {
		if (!sameProfileValue(active?.[field], requested?.[field])) {
			diffFields.push(field);
		}
	}
	return diffFields.length === 0
		? { compatible: true }
		: { compatible: false, diffFields };
}

/**
 * Load and apply integrations on the checkout's config without allocating
 * ports or reaching Docker: used for synchronous `--profile` / `<app>` checks
 * before daemonizing or merging into a live run.
 */
export async function loadConfigForPrecheck(
	cwd: string,
	options: { configPath?: string; profile?: string } = {},
): Promise<{ root: string; config: IntegrationConfig } | undefined> {
	const location = resolveConfigLocation(cwd, {
		configPath: options.configPath,
	});
	if (!location) return undefined;

	const mod = (await import(location.configPath)) as { default?: unknown };
	if (mod.default === undefined) {
		throw new CliError(
			`Config file ${location.configPath} has no default export.`,
		);
	}
	const raw = evaluateConfigExport(
		mod.default,
		{ root: location.root, configDir: location.configDir },
		location.configPath,
	) as unknown as IntegrationConfig;
	const config = applyProfileIntegrations(raw, {
		root: location.root,
		profile: options.profile,
		external: location.external,
	});
	return { root: location.root, config };
}

/**
 * Validate requested `--profile` and/or explicit `<app>...` against `config`
 * synchronously and return the startable app names in start order.
 */
export function resolveRequestedApps(
	config: IntegrationConfig,
	request: { profile?: string; apps?: readonly string[] },
): {
	targetApps: string[];
	allStartableApps: string[];
} {
	const profiles = config.profiles ?? {};
	if (request.profile !== undefined && !profiles[request.profile]) {
		const { message, hint } = describeUnknownProfile(request.profile, profiles);
		throw new CliError(message, [hint]);
	}

	const resolved = resolveConfig({
		services: config.services ?? {},
		apps: config.apps ?? {},
	});
	const allStartableApps = Object.keys(startableApps(resolved.apps, false));

	let selected: string[] | undefined;
	if (request.apps !== undefined) {
		try {
			assertOnlyAppNames(resolved.apps, request.apps);
		} catch (error) {
			throw new CliError(
				error instanceof Error ? error.message : String(error),
			);
		}
		selected = [...request.apps];
	} else {
		const active = selectActiveProfile(config.profiles, request.profile);
		selected = active?.apps ? [...active.apps] : undefined;
	}

	const planned = planStart(resolved.apps, resolved.services, {
		onlyApps: selected,
	});
	return {
		targetApps: Object.keys(startableApps(planned.apps, false)),
		allStartableApps,
	};
}

/** Apps configured with a `devCommand` that are not currently live in `run`. */
export function notStartedAppsForRun(
	allStartableApps: readonly string[],
	run: Pick<RunEntry, "apps">,
): string[] {
	const inRun = new Set(run.apps.map((app) => app.name));
	return allStartableApps.filter((name) => !inRun.has(name));
}

/** Error message + hints when a requested profile conflicts with a live run's profile. */
export function profileConflictError(input: {
	activeProfile: string | undefined;
	requestedProfile: string | undefined;
	pid: number;
	diffFields: readonly string[];
	allowTakeoverHint: boolean;
}): { message: string; hints: string[] } {
	const bin = cliName();
	const from = input.activeProfile ?? "default";
	const to = input.requestedProfile ?? "default";
	const takeover = input.allowTakeoverHint ? " (or pass --takeover)" : "";
	return {
		message: `Cannot switch from profile "${from}" to "${to}" while a run is active (pid ${input.pid}): profile config differs (${input.diffFields.join(", ")}).`,
		hints: [
			`Stop the active run first with \`${bin} stop\`, then start profile "${to}"${takeover}.`,
		],
	};
}

/**
 * Wait on a live run for `--wait-seed` and/or `--wait-warmed` after apps are up.
 */
export async function waitForLiveRunSettle(
	run: RunEntry,
	options: {
		waitSeed?: boolean;
		waitWarmed?: boolean;
		timeoutMs: number;
	},
): Promise<{
	run: RunEntry | undefined;
	timedOut: boolean;
	failures: RunFailure[];
}> {
	if (!options.waitSeed && !options.waitWarmed) {
		return { run, timedOut: false, failures: [] };
	}

	const watch = watchCheckoutRuns(run.root, {
		fallbackMs: REGISTRY_FALLBACK_MS,
	});
	try {
		const deadline = Date.now() + options.timeoutMs;
		const read = async () =>
			(await watch.read()).find((entry) => entry.sessionId === run.sessionId);
		const polled = await pollRuns(
			read,
			(entry) => {
				if (!entry) return { entry: undefined, failures: [] as RunFailure[] };

				const failures: RunFailure[] = [];
				if (options.waitSeed) {
					const seed = seedWaitVerdict(entry);
					if (seed === "pending") return undefined;
					if (seed === "failed" && entry.seed) {
						failures.push(
							describeSeedFailure(
								`The seed failed: \`${entry.seed.command}\`. The apps keep running.`,
								[],
								[],
								[`\`${cliName()} logs seed\` has its whole output`],
							),
						);
						return { entry, failures };
					}
				}
				if (options.waitWarmed) {
					const warm = warmWaitState(entry);
					if (warm.pending) return undefined;
					if (warm.failures.length > 0) {
						failures.push(...warm.failures);
					}
				}
				return { entry, failures };
			},
			{ deadline, next: watch.next },
		);
		if (polled.kind === "timed-out") {
			return { run: polled.last, timedOut: true, failures: [] };
		}
		if (polled.kind === "interrupted") {
			return { run: polled.last, timedOut: false, failures: [] };
		}
		return {
			run: polled.value.entry,
			timedOut: false,
			failures: polled.value.failures,
		};
	} finally {
		watch.close();
	}
}
