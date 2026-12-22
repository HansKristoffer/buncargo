/**
 * Filesystem reader for `<root>/.infisical.json`, kept separate from pure
 * `scope.ts` so `buncargo` config helpers stay free of `node:fs` I/O.
 */

import { join } from "node:path";
import { isRecord, mapValues } from "hanzio";
import type { SecretsHolder, SecretsScopeInput } from "../../types";
import { readJsonDocumentSync } from "../registry-file";
import { isScopeList } from "./scope";

/** Read `workspaceId` from `<root>/.infisical.json`, or `undefined` if absent/invalid. */
export function readInfisicalProjectId(root: string): string | undefined {
	const workspaceId = readJsonDocumentSync(
		join(root, ".infisical.json"),
		isRecord,
	)?.workspaceId;
	return typeof workspaceId === "string" && workspaceId.trim() !== ""
		? workspaceId.trim()
		: undefined;
}

export function fillScopeProjectId(
	input: SecretsScopeInput | false | undefined,
	projectId: string,
): SecretsScopeInput | false | undefined {
	if (!input) return input;
	if (isScopeList(input)) {
		const [first, ...rest] = input;
		if (!first || first.projectId) return input;
		return [{ ...first, projectId }, ...rest];
	}
	return input.projectId ? input : { ...input, projectId };
}

/** The parts of a config that can hold a `secrets` scope. */
interface SecretsHolders extends SecretsHolder {
	apps?: Record<string, SecretsHolder>;
	seed?: SecretsHolder;
	migrations?: SecretsHolder[];
	profiles?: Record<string, SecretsHolder>;
}

function hasAnySecretsField(config: SecretsHolders): boolean {
	const holders = [
		config,
		config.seed,
		...(config.migrations ?? []),
		...Object.values(config.apps ?? {}),
		...Object.values(config.profiles ?? {}),
	];
	return holders.some((holder) => Boolean(holder?.secrets));
}

/**
 * Fill omitted `projectId` fields from `<root>/.infisical.json`'s `workspaceId`
 * on declared `secrets` scopes without opting in configs or apps that never
 * declared `secrets`. The file is read (through `readProjectId`, which may
 * memoize it) only for a config that declares `secrets` somewhere.
 */
export function applyInfisicalProjectConfig<T extends SecretsHolders>(
	config: T,
	readProjectId: () => string | undefined,
): T {
	if (!hasAnySecretsField(config)) return config;
	const projectId = readProjectId();
	if (!projectId) return config;

	const fill = <H extends SecretsHolder>(holder: H): H =>
		holder.secrets
			? { ...holder, secrets: fillScopeProjectId(holder.secrets, projectId) }
			: holder;

	// Every other scope falls back to the config-level one's project.
	if (config.secrets) return fill(config);

	const { apps, seed, migrations, profiles } = config;
	const filled = {
		...config,
		...(profiles ? { profiles: mapValues(profiles, fill) } : {}),
	};
	// Off for all of them, though a profile can turn it back on.
	if (config.secrets === false) return filled;
	return {
		...filled,
		...(apps ? { apps: mapValues(apps, fill) } : {}),
		...(seed ? { seed: fill(seed) } : {}),
		...(migrations ? { migrations: migrations.map(fill) } : {}),
	};
}
