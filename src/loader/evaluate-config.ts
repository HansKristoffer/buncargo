import { isRecord } from "hanzio";
import type { DevConfigContext } from "../types";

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
