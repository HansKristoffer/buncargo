import {
	type CollectedScope,
	collectScopes,
	integrationSecretScopes,
} from "../core/secrets/index";
import type {
	BuncargoIntegration,
	IntegrationAdds,
	SecretsHolder,
	SecretsScopeInput,
} from "../types";

/** The part of an environment that names Infisical scopes. */
interface SecretsConfig {
	readonly root: string;
	readonly secrets?: SecretsScopeInput | false;
	readonly apps: Readonly<Record<string, SecretsHolder>>;
	readonly integrations?: readonly BuncargoIntegration<IntegrationAdds>[];
}

/**
 * Every Infisical scope dev.config.ts names, distinct: the config-level one
 * (migrations, the seed, `exec`), each app's, each task's custom scope, and
 * any integration scopes. What `secrets check` and `doctor` read; `dev` passes
 * only its selected apps.
 */
export function configSecretScopes(
	env: SecretsConfig,
	tasks: Readonly<Record<string, SecretsHolder>> | undefined,
): CollectedScope[] {
	const integrationScopes = integrationSecretScopes(env.integrations, {
		selectedApps: Object.keys(env.apps),
		root: env.root,
		defaults: env.secrets,
	});
	const taskScopes = Object.entries(tasks ?? {}).flatMap(([name, task]) =>
		task.secrets ? [[`task:${name}`, task.secrets] as const] : [],
	);
	return collectScopes(
		[
			["config", env.secrets],
			...Object.entries(env.apps).flatMap(([name, app]) =>
				app.secrets ? [[name, app.secrets] as const] : [],
			),
			...taskScopes,
			...integrationScopes,
		],
		env.secrets,
	);
}
