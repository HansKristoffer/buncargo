import { isRecord } from "hanzio";
import type { DevConfigContext } from "../types";
import type { ResolvedConfigLocation } from "./find-config-file";

/**
 * Evaluate a config module's `default` export: either a plain config object
 * (`defineDevConfig({ ... })`) or a synchronous factory
 * (`defineDevConfig((ctx) => ({ ... }))` / `(ctx) => defineDevConfig({ ... })`).
 */
export function evaluateConfigExport(
	exported: unknown,
	ctx: DevConfigContext,
	configPath: string,
): Record<string, unknown> {
	const resolved =
		typeof exported === "function"
			? (exported as (context: DevConfigContext) => unknown)(ctx)
			: exported;

	if (resolved instanceof Promise) {
		throw new Error(
			`Config factory in "${configPath}" must be synchronous (returned a Promise).`,
		);
	}

	if (!isRecord(resolved)) {
		throw new Error(
			`Invalid config in "${configPath}". Use defineDevConfig() and export as default.`,
		);
	}

	return resolved;
}

/** The config at `location`, evaluated; undefined when it has no default export. */
export async function importConfigExport(
	{ configPath, root, configDir }: ResolvedConfigLocation,
	profile?: string,
): Promise<Record<string, unknown> | undefined> {
	const mod = (await import(configPath)) as { default?: unknown };
	if (mod.default === undefined) return undefined;
	return evaluateConfigExport(
		mod.default,
		{ root, configDir, profile },
		configPath,
	);
}
