import {
	collectScopes,
	ensureSecretsSession,
	fetchScopeSecrets,
	formatMissingRequiredSecrets,
	type InfisicalScope,
	missingRequiredSecrets,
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
	extraScopes: readonly (readonly [string, SecretsScopeInput])[];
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
			...input.extraScopes,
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
		/** An app's non-secret env, so computed keys satisfy `required`. */
		appEnv: (name: string) => Record<string, string>;
		/** The apps held to their `required` keys: those the start spawns. */
		requiredApps: Record<string, SecretsHolder>;
	},
): Promise<void> {
	const { signal } = input;
	const scopes = startSecretScopes(input);
	if (scopes.length === 0) return;

	// Every scope at once: `fetchScopeSecrets` shares the token and session
	// underneath, for CLI and Machine Identity alike.
	const fetches = Promise.allSettled(
		scopes.map((scope) => fetchScopeSecrets(scope, { signal })),
	);
	// Fast-fail if a CLI site has no session at all (shares the same cache).
	await ensureSecretsSession(scopes, { signal });

	const results = await fetches;
	signal?.throwIfAborted();

	const fetched = new Map<string, Record<string, string>>();
	for (const [index, result] of results.entries()) {
		if (result.status === "fulfilled") {
			fetched.set(scopeKey(scopes[index]), result.value);
		} else if (stopsTheRun(result.reason)) {
			throw result.reason;
		}
	}

	const secretsOf = (name: string): Record<string, string> => {
		const { secrets } = input.requiredApps[name];
		const layers = resolveScopes(secrets, input.defaults).map((scope) =>
			fetched.get(scopeKey(scope)),
		);
		return Object.assign({}, ...layers);
	};
	const missing = missingRequiredSecrets(input.requiredApps, (name) => ({
		...process.env,
		...secretsOf(name),
		...input.appEnv(name),
	}));
	if (Object.keys(missing).length > 0) {
		throw new Error(formatMissingRequiredSecrets(missing));
	}
}
