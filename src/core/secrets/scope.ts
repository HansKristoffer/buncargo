import { mapValues, trimTrailingSlash } from "hanzio";
import type {
	BuncargoIntegration,
	IntegrationAdds,
	SecretsHolder,
	SecretsScopeConfig,
	SecretsScopeInput,
} from "../../types";
import { cliName, secretsEnvironment } from "../runtime-flags";

/**
 * What an Infisical scope means, resolved from dev.config.ts. Pure: no
 * fetching, no state.
 */

export interface InfisicalScope {
	projectId: string;
	/**
	 * Scope the CLI user session to this organization. Unset: the session's
	 * own, and when that one is refused the project, whichever other
	 * organization of the login owns it.
	 */
	organizationId?: string;
	environment: string;
	siteUrl: string;
	/** Folder, matching hanzio's secretPath. Default "/". */
	path: string;
	/** Inject only these keys. */
	only?: readonly string[];
	/** Never inject these keys. */
	exclude?: readonly string[];
}

/** Same default as hanzio: the EU cloud. */
const DEFAULT_INFISICAL_SITE_URL = "https://eu.infisical.com";

/** Narrow a {@link SecretsScopeInput} to a layered scope array. */
export function isScopeList(
	input: SecretsScopeInput | false | undefined,
): input is readonly SecretsScopeConfig[] {
	return Array.isArray(input);
}

/** The primary defaults scope (first entry when config-level defaults are layered). */
export function primaryScope(
	input: SecretsScopeInput | false | undefined,
): SecretsScopeConfig | undefined {
	if (!input) return undefined;
	return isScopeList(input) ? input[0] : input;
}

/** The folder a scope reads; scopes that differ only in their filters share one fetch. */
export function folderKey(scope: InfisicalScope): string {
	return `${scope.siteUrl}|${scope.organizationId ?? ""}|${scope.projectId}|${scope.environment}|${scope.path}`;
}

/** A scope's identity: its folder and the keys it lets through. */
export function scopeKey(scope: InfisicalScope): string {
	const filter = (keys: readonly string[] | undefined) =>
		keys ? [...keys].sort().join(",") : "";
	return `${folderKey(scope)}|${filter(scope.only)}|${filter(scope.exclude)}`;
}

/** A scope's connection fields: what later layers inherit from the first. */
function connectionFields(scope: SecretsScopeConfig): SecretsScopeConfig {
	return {
		...(scope.projectId ? { projectId: scope.projectId } : {}),
		...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
		...(scope.environment ? { environment: scope.environment } : {}),
		...(scope.siteUrl ? { siteUrl: scope.siteUrl } : {}),
	};
}

/** Connection-only defaults extracted from a layered config's first entry. */
function connectionDefaultsOf(
	input: SecretsScopeInput | false | undefined,
): SecretsScopeConfig | undefined {
	const primary = primaryScope(input);
	if (!primary) return undefined;
	return isScopeList(input) ? connectionFields(primary) : primary;
}

/** One scope entry, every field it omits taken from `defaults`. */
function resolveSingleScope(
	scope: SecretsScopeConfig,
	defaults: SecretsScopeConfig | undefined,
	env: NodeJS.ProcessEnv,
): InfisicalScope | undefined {
	const projectId = scope.projectId ?? defaults?.projectId;
	if (!projectId) return undefined;
	const organizationId = scope.organizationId ?? defaults?.organizationId;
	const siteUrl =
		scope.siteUrl ?? defaults?.siteUrl ?? DEFAULT_INFISICAL_SITE_URL;
	const environment =
		scope.environment ??
		defaults?.environment ??
		secretsEnvironment(env) ??
		"dev";
	const only = scope.only ?? defaults?.only;
	const exclude = scope.exclude ?? defaults?.exclude;
	return {
		projectId,
		...(organizationId ? { organizationId } : {}),
		environment,
		siteUrl: trimTrailingSlash(siteUrl),
		path: scope.path ?? defaults?.path ?? "/",
		...(only ? { only } : {}),
		...(exclude ? { exclude } : {}),
	};
}

/** One layer a scope input reads: the entry it came from, and its scope when a project id is in reach. */
interface ScopeLayer {
	entry: SecretsScopeConfig;
	scope: InfisicalScope | undefined;
}

/** A layered list, each later entry falling back to the first's connection fields. */
function listLayers(
	entries: readonly SecretsScopeConfig[],
	defaults: SecretsScopeConfig | undefined,
	env: NodeJS.ProcessEnv,
): ScopeLayer[] {
	// Filters stay on the layer that names them.
	const shared = { ...defaults, only: undefined, exclude: undefined };
	return entries.map((entry, index) => {
		const inherited =
			index > 0 ? { ...shared, ...connectionFields(entries[0]) } : shared;
		return { entry, scope: resolveSingleScope(entry, inherited, env) };
	});
}

/**
 * The ordered layers a single or layered scope input reads against the
 * config-level defaults, unresolved ones included: what both
 * {@link resolveScopes} and {@link applySecretDefaults} decide from.
 */
function resolveLayers(
	scope: SecretsScopeInput | false | undefined,
	defaults: SecretsScopeInput | false | undefined,
	env: NodeJS.ProcessEnv,
): ScopeLayer[] {
	if (scope === false || defaults === false) return [];
	const inherited = isScopeList(defaults)
		? listLayers(defaults, undefined, env)
		: [];
	// Config or profile overlays: what layered defaults add to a scope of its own.
	const overlays = inherited.slice(1);

	if (isScopeList(scope)) {
		const primary = listLayers(scope, connectionDefaultsOf(defaults), env);
		const seen = new Set(
			primary.flatMap((layer) => (layer.scope ? [scopeKey(layer.scope)] : [])),
		);
		const trailing = overlays.filter(
			(layer) => layer.scope && !seen.has(scopeKey(layer.scope)),
		);
		return [...primary, ...trailing];
	}

	// Nothing of its own (undeclared, `{}` or `{ required }`) inherits every
	// layer. One declaring its own fields (e.g. `{ path: "/frontend" }`)
	// resolves against the first and keeps the overlays on top.
	const entry = scope ?? {};
	const { required: _, ...ownFields } = entry;
	const hasOwnFields = Object.values(ownFields).some(
		(value) => value !== undefined,
	);
	if (inherited.length > 0 && !hasOwnFields) return inherited;
	const primary = resolveSingleScope(entry, primaryScope(defaults), env);
	return [{ entry, scope: primary }, ...overlays];
}

function resolvedLayers(
	layers: readonly ScopeLayer[],
): { entry: SecretsScopeConfig; scope: InfisicalScope }[] {
	return layers.flatMap(({ entry, scope }) =>
		scope ? [{ entry, scope }] : [],
	);
}

/**
 * The concrete scopes a single or layered input reads against the config-level
 * defaults, in order: later ones override earlier ones. One with no project id
 * in reach is left out.
 */
export function resolveScopes(
	scope: SecretsScopeInput | false | undefined,
	defaults: SecretsScopeInput | false | undefined,
	env: NodeJS.ProcessEnv = process.env,
): InfisicalScope[] {
	return resolvedLayers(resolveLayers(scope, defaults, env)).map(
		(layer) => layer.scope,
	);
}

/**
 * The scopes a command reads: an explicit override (`false` reads none), else
 * the app's own `secrets` (none when it has none), else the config-level ones.
 */
export function commandSecretScopes(
	env: {
		readonly secrets?: SecretsScopeInput | false;
		readonly apps: Readonly<Record<string, SecretsHolder>>;
	},
	app: string | undefined,
	override?: SecretsScopeInput | false,
): InfisicalScope[] {
	const scope =
		override ?? (app === undefined ? env.secrets : env.apps[app]?.secrets);
	return scope ? resolveScopes(scope, env.secrets) : [];
}

/** Each scope the integrations name, with the integration's name. */
export function integrationSecretScopes(
	integrations: readonly BuncargoIntegration<IntegrationAdds>[] | undefined,
	input: Parameters<
		NonNullable<BuncargoIntegration<IntegrationAdds>["secretScopes"]>
	>[0],
) {
	return (integrations ?? []).flatMap((integration) =>
		(integration.secretScopes?.(input) ?? []).map(
			(scope) => [integration.name, scope] as const,
		),
	);
}

/**
 * Merge a base `secrets` config with an override (used by `mergeConfigs` and
 * active `profiles.<name>.secrets`).
 */
export function mergeSecretsConfig(
	base: SecretsScopeInput | false | undefined,
	override: SecretsScopeInput | false | undefined,
): SecretsScopeInput | false | undefined {
	if (override === undefined) return base;
	if (override === false || base === undefined || base === false) {
		return override;
	}

	const basePrimary = primaryScope(base);
	if (isScopeList(override)) {
		const [first, ...rest] = override;
		if (!first || !basePrimary) return override;
		return [{ ...connectionFields(basePrimary), ...first }, ...rest];
	}

	if (isScopeList(base)) {
		return base.map((entry, index) =>
			index === 0 ? { ...entry, ...override } : entry,
		);
	}

	return { ...base, ...override };
}

/** Deduplicated union of `required` keys across one or layered scopes. */
export function requiredSecretKeys(
	input: SecretsScopeInput | false | undefined,
): string[] {
	if (!input) return [];
	const list = isScopeList(input) ? input : [input];
	return [...new Set(list.flatMap((entry) => entry.required ?? []))];
}

/**
 * Bake the config-level defaults into every opted-in app's own scope(s): the
 * spawners read `app.secrets` and nothing else.
 */
export function applySecretDefaults<
	TApps extends Record<string, SecretsHolder>,
>(
	apps: TApps,
	defaults: SecretsScopeInput | false | undefined,
	env: NodeJS.ProcessEnv,
): TApps {
	const all: Record<string, SecretsHolder> = apps;
	if (defaults === false) {
		return mapValues(all, (app) => ({ ...app, secrets: false })) as TApps;
	}

	if (!Object.values(apps).some((app) => app.secrets)) return apps;

	return mapValues(all, (app) => {
		const own = app.secrets;
		if (!own) return app;

		const layers = resolveLayers(own, defaults, env);
		if (isScopeList(own)) {
			// A layer that resolves nothing stays as written.
			const secrets = layers.map(({ entry, scope }) =>
				withRequired(scope ?? entry, entry.required),
			);
			return { ...app, secrets };
		}

		const [first, ...overlays] = resolvedLayers(layers);
		if (!first) return app;
		// The first layer carries the app's own `required` with layer 0's.
		const required = new Set([
			...(isScopeList(defaults) ? requiredSecretKeys(defaults[0]) : []),
			...(own.required ?? []),
		]);
		const primary = withRequired(first.scope, [...required]);
		return {
			...app,
			secrets:
				overlays.length === 0
					? primary
					: [
							primary,
							...overlays.map(({ entry, scope }) =>
								withRequired(scope, entry.required),
							),
						],
		};
	}) as TApps;
}

/** `required` is not part of a scope's identity, so resolving one drops it: put it back. */
function withRequired(
	scope: SecretsScopeConfig,
	required: readonly string[] | undefined,
): SecretsScopeConfig {
	return required?.length ? { ...scope, required } : scope;
}

/** One distinct scope and who reads it: `config`, an app's name, or another label. */
export interface CollectedScope {
	scope: InfisicalScope;
	usedBy: string[];
}

/**
 * The distinct scopes a set of readers names, in first-seen order. A reader
 * that names nothing reads the defaults; one with `false`, or no project id in
 * reach, reads none. An app that declares nothing is not opted in, so callers
 * leave such apps out.
 */
export function collectScopes(
	readers: Iterable<
		readonly [user: string, scope: SecretsScopeInput | false | undefined]
	>,
	defaults: SecretsScopeInput | false | undefined,
): CollectedScope[] {
	const scopes = new Map<string, CollectedScope>();
	for (const [user, config] of readers) {
		for (const scope of resolveScopes(config, defaults)) {
			const key = scopeKey(scope);
			const known = scopes.get(key);
			if (known) {
				if (!known.usedBy.includes(user)) known.usedBy.push(user);
			} else {
				scopes.set(key, { scope, usedBy: [user] });
			}
		}
	}
	return [...scopes.values()];
}

function secretGlobRegExp(pattern: string): RegExp {
	const escaped = pattern
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*/g, ".*")
		.replace(/\?/g, ".");
	return new RegExp(`^${escaped}$`);
}

/**
 * Whether a secret key matches one of `patterns`: an exact name or a glob (`*`
 * any characters, `?` one).
 */
export function secretMatcher(
	patterns: readonly string[],
): (key: string) => boolean {
	const globs = patterns.map(secretGlobRegExp);
	return (key) => globs.some((glob) => glob.test(key));
}

/** The keys of `values` the scope lets through (`only`, then `exclude`). */
export function filterScopeKeys(
	scope: InfisicalScope,
	values: Record<string, string>,
): Record<string, string> {
	if (!scope.only && !scope.exclude) return values;
	const isWanted = scope.only ? secretMatcher(scope.only) : () => true;
	const isExcluded = secretMatcher(scope.exclude ?? []);
	return Object.fromEntries(
		Object.entries(values).filter(([key]) => isWanted(key) && !isExcluded(key)),
	);
}

/** `project env/path @ site`, the way buncargo prints a scope. */
export function describeScope(scope: InfisicalScope): string {
	const path = scope.path === "/" ? "" : scope.path;
	const org = scope.organizationId ? ` org ${scope.organizationId}` : "";
	return `${scope.projectId} ${scope.environment}${path} @ ${scope.siteUrl}${org}`;
}

/**
 * `secrets.required` keys an app would start without, per app.
 *
 * Checked against everything the app will actually get: the fetched secrets,
 * the developer's environment and the computed env.
 */
export function missingRequiredSecrets(
	apps: Record<string, SecretsHolder>,
	provided: (name: string) => Record<string, string | undefined>,
): Record<string, string[]> {
	const missing: Record<string, string[]> = {};
	for (const [name, app] of Object.entries(apps)) {
		const required = requiredSecretKeys(app.secrets);
		if (required.length === 0) continue;
		const absent = missingKeys(required, provided(name));
		if (absent.length > 0) missing[name] = absent;
	}
	return missing;
}

/**
 * The `required` keys `env` leaves unset or empty: the rule `dev` refuses to
 * start on, and the one `buncargo secrets ls` reports with.
 */
export function missingKeys(
	required: readonly string[],
	env: Record<string, string | undefined>,
): string[] {
	return required.filter((key) => !env[key]);
}

/** One error message naming every missing `required` key per app/target. */
export function formatMissingRequiredSecrets(
	missing: Readonly<Record<string, readonly string[]>>,
): string {
	const missingLines = Object.entries(missing)
		.map(([name, keys]) => `  ${name}: ${keys.join(", ")}`)
		.join("\n");
	return `Required secrets are missing:\n${missingLines}\nAdd them to the app's Infisical scope, or export them. \`${cliName()} secrets ls\` shows what each app gets.`;
}
