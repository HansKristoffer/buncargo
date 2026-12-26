import { startTimer } from "hanzio";
import type { SecretsHolder } from "../../types";
import { secretsEnvironment } from "../runtime-flags";
import { stopsTheRun } from "./auth";
import {
	describeSecretsError,
	fetchScopeSecrets,
	reportScopeOnce,
	warnSecretsOnce,
} from "./fetch";
import {
	collectScopes,
	formatMissingRequiredSecrets,
	type InfisicalScope,
	missingRequiredSecrets,
	resolveScopes,
	scopeKey,
} from "./scope";

/**
 * Fetch every scope the selected apps name and return each app's own values,
 * layered in declared order, without the keys the developer already exported.
 * A failed scope warns and yields nothing; a missing or expired session throws.
 */
export async function loadAppSecrets(
	apps: Record<string, SecretsHolder>,
	options: {
		signal?: AbortSignal;
		onWait?: (ms: number) => void;
	} = {},
): Promise<Record<string, Record<string, string>>> {
	// An app that declared nothing is not opted in, whatever the defaults say.
	const readers = Object.entries(apps).flatMap(([name, app]) =>
		app.secrets ? [[name, app.secrets] as const] : [],
	);
	const scopes = collectScopes(readers, undefined);
	if (scopes.length === 0) return {};

	const elapsed = startTimer();
	let layers: Record<string, string>[];
	try {
		layers = await fetchEachScope(
			scopes.map(({ scope }) => scope),
			{
				signal: options.signal,
				onFetched: (scope, fetched, index) => {
					const kept = withoutExported(fetched);
					reportInjected(scope, scopes[index].usedBy, Object.keys(kept));
					return kept;
				},
				warning: (error, index) =>
					`Could not load Infisical secrets for ${scopes[index].usedBy.join(", ")}: ${describeSecretsError(error)} Each app will fetch its own.`,
			},
		);
	} finally {
		options.onWait?.(elapsed());
	}
	const fetchedByScope = new Map(
		scopes.map(({ scope }, index) => [scopeKey(scope), layers[index]]),
	);

	const values: Record<string, Record<string, string>> = {};
	for (const [name, secrets] of readers) {
		const own = resolveScopes(secrets, undefined);
		if (own.length === 0) continue;
		const inOrder = own.map((scope) => fetchedByScope.get(scopeKey(scope)));
		values[name] = Object.assign({}, ...inOrder);
	}
	return values;
}

/**
 * Refuse with one error that names every missing required key per app. A key
 * the shell or `appEnv` sets counts as present.
 */
export function assertRequiredSecrets(
	apps: Record<string, SecretsHolder>,
	secretsOf: (name: string) => Record<string, string> | undefined,
	appEnv: (name: string) => Record<string, string>,
): void {
	const missing = missingRequiredSecrets(apps, (name) => ({
		...process.env,
		...secretsOf(name),
		...appEnv(name),
	}));
	if (Object.keys(missing).length > 0) {
		throw new Error(formatMissingRequiredSecrets(missing));
	}
}

/**
 * Fetch each scope in parallel, keeping what `onFetched` returns. A failed
 * scope warns once (`warning`) and yields nothing; an abort, or a missing or
 * expired session every scope would wait on, throws.
 */
export async function fetchEachScope(
	scopes: readonly InfisicalScope[],
	options: {
		signal?: AbortSignal;
		onFetched?: (
			scope: InfisicalScope,
			fetched: Record<string, string>,
			index: number,
		) => Record<string, string>;
		warning: (error: unknown, index: number) => string;
	},
): Promise<Record<string, string>[]> {
	const { signal } = options;
	return Promise.all(
		scopes.map(async (scope, index) => {
			try {
				const fetched = await fetchScopeSecrets(scope, { signal });
				return options.onFetched?.(scope, fetched, index) ?? fetched;
			} catch (error) {
				signal?.throwIfAborted();
				if (stopsTheRun(error)) throw error;
				warnSecretsOnce(scope, options.warning(error, index));
				return {};
			}
		}),
	);
}

/**
 * One line per scope naming the keys it injects, never a value. A non-`dev`
 * environment the shell picked (`SECRETS_ENV=prod` left over from a deploy) is
 * a warning: a local stack is about to run with that environment's keys.
 */
function reportInjected(
	scope: InfisicalScope,
	usedBy: readonly string[],
	keys: readonly string[],
): void {
	const names = keys.length > 0 ? [...keys].sort().join(", ") : "no keys";
	const path = scope.path === "/" ? "" : scope.path;
	const from = `${scope.projectId} ${scope.environment}${path}`;
	const fromShell =
		scope.environment !== "dev" && secretsEnvironment() === scope.environment;
	reportScopeOnce(
		scope,
		fromShell
			? `SECRETS_ENV=${scope.environment} in this shell: ${usedBy.join(", ")} get Infisical ${from}: ${names}. Unset SECRETS_ENV, or set secrets.environment in dev.config.ts.`
			: `Infisical ${from} for ${usedBy.join(", ")}: ${names}`,
		{ warn: fromShell },
	);
}

/** The developer's own exports outrank the project's. */
export function withoutExported(
	values: Record<string, string>,
): Record<string, string> {
	return Object.fromEntries(
		Object.entries(values).filter(([name]) => process.env[name] === undefined),
	);
}
