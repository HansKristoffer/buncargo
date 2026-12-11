import {
	collectScopes,
	ensureSecretsSession,
	fetchScopeSecrets,
	formatMissingRequiredSecrets,
	type InfisicalScope,
	missingRequiredSecrets,
	requiredSecretKeys,
	resolveScopes,
	scopeKey,
	stopsTheRun,
} from "../core/secrets/index";
import type {
	MigrationConfig,
	SecretsHolder,
	SecretsScopeInput,
} from "../types";

export interface StartSecretsSelection {
	apps: Record<string, SecretsHolder>;
	defaults?: SecretsScopeInput | false;
	seed?: SecretsScopeInput | false;
	includeSeed: boolean;
	migrations: MigrationConfig[];
	/** Extra scopes contributed by integrations (e.g. `firebase({ functionsEnv })`). */
	extraScopes?: readonly (readonly [string, SecretsScopeInput])[];
}

/** The distinct scopes a start reads: its apps', the seed's, migrations' and integrations'. */
function startSecretScopes(input: StartSecretsSelection): InfisicalScope[] {
	return collectScopes(
		[
			...Object.entries(input.apps).flatMap(([name, app]) =>
				app.secrets ? [[name, app.secrets] as const] : [],
			),
			...(input.includeSeed ? [["seed", input.seed] as const] : []),
			...input.migrations.map(
				(migration) => [migration.name, migration.secrets] as const,
			),
			...(input.extraScopes ?? []),
		],
		input.defaults,
	).map(({ scope }) => scope);
}

/**
 * Prefetch every selected scope (CLI and Machine Identity alike) and validate
 * auth + `required` secrets before any Docker network, volume, container, or
 * migration is created.
 *
 * Consumers (`loadAppSecrets`, `loadScopeSecrets`, `functionsEnv`) reuse the
 * cached scope promises at zero extra network or CLI cost.
 */
export async function preflightStartSecrets(
	input: StartSecretsSelection & {
		signal?: AbortSignal;
		env?: NodeJS.ProcessEnv;
		/** Compute an app's non-secret env so computed keys satisfy `required`. */
		appEnv?: (name: string) => Record<string, string>;
		/** Validate `required` keys on these apps (e.g. startable apps). */
		requiredApps?: Record<string, SecretsHolder>;
	},
): Promise<void> {
	const scopes = startSecretScopes(input);
	if (scopes.length === 0) return;

	const env = input.env ?? process.env;
	// Fire all scope GETs immediately (both CLI and Machine Identity); `fetchScopeSecrets`
	// deduplicates the underlying token/session acquisition in SharedRequestCache.
	const scopePromises = scopes.map((scope) => {
		const pending = fetchScopeSecrets(scope, { signal: input.signal, env });
		void pending.catch(() => {});
		return { scope, pending };
	});

	// Fast-fail if a CLI site has no session at all (shares the same cache).
	await ensureSecretsSession(scopes, { signal: input.signal, env });

	const settled = await Promise.allSettled(
		scopePromises.map(({ pending }) => pending),
	);
	input.signal?.throwIfAborted();

	const valuesByScope = new Map<InfisicalScope, Record<string, string>>();
	for (const [index, result] of settled.entries()) {
		if (result.status === "rejected") {
			if (stopsTheRun(result.reason, env)) throw result.reason;
			continue;
		}
		const entry = scopePromises[index];
		if (entry) valuesByScope.set(entry.scope, result.value);
	}

	const appsToValidate = input.requiredApps ?? input.apps;
	const appsWithRequired = Object.fromEntries(
		Object.entries(appsToValidate).filter(
			([, app]) => requiredSecretKeys(app.secrets).length > 0,
		),
	);
	if (Object.keys(appsWithRequired).length === 0) return;

	const valuesByKey = new Map<string, Record<string, string>>();
	for (const [scope, values] of valuesByScope) {
		valuesByKey.set(scopeKey(scope), values);
	}

	const fetchedByApp: Record<string, Record<string, string>> = {};
	for (const [name, app] of Object.entries(appsWithRequired)) {
		const merged: Record<string, string> = {};
		if (app.secrets) {
			for (const scope of resolveScopes(app.secrets, input.defaults, env)) {
				Object.assign(merged, valuesByKey.get(scopeKey(scope)));
			}
		}
		fetchedByApp[name] = merged;
	}

	const missing = missingRequiredSecrets(appsWithRequired, (name) => ({
		...env,
		...fetchedByApp[name],
		...(input.appEnv?.(name) ?? {}),
	}));
	if (Object.keys(missing).length > 0) {
		throw new Error(formatMissingRequiredSecrets(missing));
	}
}
