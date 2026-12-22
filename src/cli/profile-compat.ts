import { isRecord } from "hanzio";
import {
	describeUnknownProfile,
	profileAppLimit,
	resolveConfig,
	selectActiveProfile,
} from "../config";
import { applyProfileIntegrations } from "../config/integrations";
import type { RunEntry } from "../core/run-registry";
import { cliName } from "../core/runtime-flags";
import { evaluateConfigExport } from "../loader/evaluate-config";
import type { ResolvedConfigLocation } from "../loader/find-config-file";
import { planStart, startableApps } from "../planning";
import type { AnyProfileConfig, IntegrationConfig } from "../types";
import { CliError } from "./errors";
import type { RunFailure } from "./run-failure";

const RUNTIME_PROFILE_FIELDS = [
	"env",
	"secrets",
	"links",
	"egressGuard",
	"requireLocalHttps",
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
export async function loadStartPlan(
	location: ResolvedConfigLocation,
	request: { profile?: string; apps?: readonly string[] },
) {
	const mod = (await import(location.configPath)) as { default?: unknown };
	if (mod.default === undefined) {
		throw new CliError(
			`Config file ${location.configPath} has no default export.`,
		);
	}
	const raw = evaluateConfigExport(
		mod.default,
		{
			root: location.root,
			configDir: location.configDir,
			profile: request.profile,
		},
		location.configPath,
	) as unknown as IntegrationConfig;
	const config = applyProfileIntegrations(raw, {
		root: location.root,
		profile: request.profile,
		external: location.external,
	});
	const profiles = config.profiles ?? {};
	if (request.profile !== undefined && !profiles[request.profile]) {
		const { message, hint } = describeUnknownProfile(request.profile, profiles);
		throw new CliError(message, [hint]);
	}

	const resolved = resolveConfig({
		services: config.services ?? {},
		apps: config.apps ?? {},
	});
	const active = selectActiveProfile(profiles, request.profile);
	const selected = request.apps ?? profileAppLimit(active);
	// Throws for a name in `request.apps` that is no app.
	const planned = planStart(resolved.apps, resolved.services, {
		onlyApps: selected && [...selected],
	});
	return {
		root: location.root,
		profiles,
		request,
		targetApps: Object.keys(startableApps(planned.apps, false)),
		allStartableApps: Object.keys(startableApps(resolved.apps, false)),
	};
}

export type StartPlan = Awaited<ReturnType<typeof loadStartPlan>>;

/** Explicit app names extend the active profile without switching it. */
export function profileConflict(
	plan: StartPlan,
	run: RunEntry,
	allowTakeover: boolean,
): RunFailure | undefined {
	const { request } = plan;
	if (request.apps !== undefined) return;
	const compat = checkProfileCompatibility(
		plan.profiles,
		run.profile,
		request.profile,
	);
	if (compat.compatible) return;

	const from = run.profile ?? "default";
	const to = request.profile ?? "default";
	const takeover = allowTakeover ? " (or pass --takeover)" : "";
	return {
		code: "PROFILE_CONFLICT",
		cause: `Cannot switch from profile "${from}" to "${to}" while a run is active (pid ${run.pid}): profile config differs (${compat.diffFields.join(", ")}).`,
		output: [],
		hints: [
			`Stop the active run first with \`${cliName()} stop\`, then start profile "${to}"${takeover}.`,
		],
		next: [],
	};
}
