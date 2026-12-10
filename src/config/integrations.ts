import { getErrorMessage, isDefined, recordFromKeys } from "hanzio";
import { findMonorepoRoot } from "../core/ports";
import type {
	AppConfig,
	BuncargoIntegration,
	DevHooks,
	IntegrationConfig,
	ServiceConfig,
} from "../types";
import { activeProfileName } from "./resolve";

type AnyHooks = DevHooks<
	Record<string, ServiceConfig>,
	Record<string, AppConfig>
>;

/**
 * Marks a config whose integrations have been applied, so applying is
 * idempotent. Registered rather than a plain symbol: a CLI from another
 * install of the same version (a global one) runs a config whose `buncargo`
 * is the checkout's, and that copy must still see the mark.
 */
const APPLIED = Symbol.for("buncargo.integrations.applied");

/** Each hook runs the config's own first, then every integration's, in order. */
function composeHooks(
	own: AnyHooks | undefined,
	integrations: readonly BuncargoIntegration[],
): AnyHooks | undefined {
	const sources = [
		own,
		...integrations.map((integration) => integration.hooks),
	].filter(isDefined);
	if (sources.length <= 1) return sources[0];

	const names = new Set(sources.flatMap((hooks) => Object.keys(hooks)));
	return recordFromKeys([...names], (name) => async (...args: unknown[]) => {
		for (const hooks of sources) {
			const hook = hooks[name as keyof AnyHooks] as
				((...hookArgs: unknown[]) => unknown) | undefined;
			await hook?.(...args);
		}
	}) as AnyHooks;
}

/** What `profiles.<name>.integrations` takes: off, instances, or options by name. */
type ProfileIntegrationsOverride =
	| false
	| readonly BuncargoIntegration[]
	| Readonly<Record<string, object | undefined>>;

// `Array.isArray` narrows a readonly array out of a union only through a guard.
function isIntegrationList(
	override: Exclude<ProfileIntegrationsOverride, false>,
): override is readonly BuncargoIntegration[] {
	return Array.isArray(override);
}

/**
 * Why `profiles.<profile>.integrations.<name>` cannot take options, or
 * `undefined` when the config has an integration of that name that
 * implements `withOptions`.
 */
export function profileIntegrationOptionsError(
	profile: string,
	name: string,
	integrations: readonly BuncargoIntegration[] | undefined,
): string | undefined {
	const path = `profiles.${profile}.integrations.${name}`;
	const integration = integrations?.find((entry) => entry.name === name);
	if (!integration) {
		const configured = (integrations ?? []).map((entry) => entry.name);
		const available =
			configured.length > 0
				? `configured: ${configured.join(", ")}`
				: "the config has none";
		return `${path} names no integration in the config's integrations (${available}); add ${name}() to integrations, or pass integrations: [${name}({ ... })] in the profile`;
	}
	if (!integration.withOptions) {
		return `${path}: integration "${name}" does not take options from a profile; pass a new instance instead: integrations: [${name}({ ... })]`;
	}
	return undefined;
}

/**
 * Merge a profile's `integrations` override over the base config's integrations.
 * `false` disables every top-level integration; an array replaces base entries
 * with the same `name` in place and appends any new integrations; an object
 * rebuilds the named base entries in place with its options merged over theirs
 * (`withOptions`).
 */
function mergeProfileIntegrations(
	base: readonly BuncargoIntegration[] | undefined,
	override: ProfileIntegrationsOverride,
	profile: string,
): BuncargoIntegration[] {
	if (override === false) return [];
	if (!isIntegrationList(override)) {
		return withProfileOptions(base, override, profile);
	}
	const byName = new Map(override.map((entry) => [entry.name, entry]));
	const merged: BuncargoIntegration[] = [];
	const placed = new Set<string>();
	for (const entry of base ?? []) {
		const replacement = byName.get(entry.name);
		if (replacement) {
			merged.push(replacement);
			placed.add(entry.name);
		} else {
			merged.push(entry);
		}
	}
	for (const entry of override) {
		if (!placed.has(entry.name)) merged.push(entry);
	}
	return merged;
}

/** Each base integration a profile gives options to, rebuilt with them. */
function withProfileOptions(
	base: readonly BuncargoIntegration[] | undefined,
	optionsByName: Readonly<Record<string, object | undefined>>,
	profile: string,
): BuncargoIntegration[] {
	const errors = Object.keys(optionsByName)
		.map((name) => profileIntegrationOptionsError(profile, name, base))
		.filter(isDefined);
	if (errors.length > 0) {
		const lines = errors.map((error) => `  - ${error}`).join("\n");
		throw new Error(`Invalid dev config:\n${lines}`);
	}

	return (base ?? []).map((entry) => {
		const options = optionsByName[entry.name];
		if (options === undefined || !entry.withOptions) return entry;
		return entry.withOptions(options);
	});
}

/**
 * Apply integrations to `config`, honoring an active profile's `integrations`
 * override (`profiles.<name>.integrations`) when present.
 */
export function applyProfileIntegrations<T extends object>(
	config: T,
	options: { root?: string; profile?: string; external?: boolean } = {},
): T {
	const input = config as IntegrationConfig & {
		profiles?: Readonly<
			Record<string, { integrations?: ProfileIntegrationsOverride } | undefined>
		>;
	};
	const profileName = activeProfileName(input.profiles, options.profile);
	const profileOverride = profileName
		? input.profiles?.[profileName]
		: undefined;
	if (!profileName || profileOverride?.integrations === undefined) {
		return applyIntegrations(config, {
			root: options.root,
			external: options.external,
		});
	}
	const mergedIntegrations = mergeProfileIntegrations(
		input.integrations,
		profileOverride.integrations,
		profileName,
	);
	return applyIntegrations(
		{ ...config, integrations: mergedIntegrations },
		{ root: options.root, external: options.external },
	);
}

/**
 * Apply a config's integrations: each `config()` transform in order, then the
 * hooks, setup checks and preflight steps they contribute. Runs before
 * validation, so everything an integration adds is validated like the rest.
 * `root` is the checkout the config belongs to; without it, the one around the
 * working directory.
 */
export function applyIntegrations<T extends object>(
	config: T,
	options: { root?: string; external?: boolean } = {},
): T {
	const input = config as IntegrationConfig;
	if ((input as { [APPLIED]?: true })[APPLIED]) return config;

	const integrations = input.integrations ?? [];
	if (integrations.length === 0) return config;

	let resolved = input;
	const context = {
		root: options.root ?? findMonorepoRoot(),
		...(options.external !== undefined ? { external: options.external } : {}),
	};
	for (const integration of integrations) {
		if (!integration.config) continue;
		try {
			resolved = integration.config(resolved, context);
		} catch (error) {
			throw new Error(
				`Integration "${integration.name}" failed to apply: ${getErrorMessage(error)}`,
			);
		}
	}

	const hooks = composeHooks(resolved.hooks, integrations);
	const setupChecks = [
		...(resolved.setupChecks ?? []),
		...integrations.flatMap((integration) => integration.setupChecks ?? []),
	];
	const preflight = [
		...(resolved.preflight ?? []),
		...integrations.flatMap((integration) => integration.preflight ?? []),
	];
	return Object.assign(
		{
			...resolved,
			integrations,
			...(hooks ? { hooks } : {}),
			...(setupChecks.length > 0 ? { setupChecks } : {}),
			...(preflight.length > 0 ? { preflight } : {}),
		},
		{ [APPLIED]: true },
	) as T;
}
