import { basename } from "node:path";
import { getErrorMessage } from "hanzio";
import {
	validateCheckShape,
	validatePredeployShape,
	validateTypecheckShape,
} from "../config/validation/config-shapes";
import {
	createShapeChecks,
	type ShapeChecks,
} from "../config/validation/shape-checks";
import type { CheckConfig, TypecheckConfig } from "../types";
import { evaluateConfigExport } from "./evaluate-config";
import { resolveConfigLocation } from "./find-config-file";

export interface RootConfigKey<T> {
	config?: T;
	/** Set when the config would not load; the key's defaults apply. */
	warning?: string;
	errors: string[];
}

/**
 * One key of the root config, for a command that needs no dev environment
 * (`typecheck`, `check`, `predeploy`).
 *
 * Only the module is imported: building a dev environment would allocate
 * ports and apply integrations, none of which these commands need. A config
 * that does not load is a warning, not a failure, because the config's own
 * typecheck reports what is wrong with it; an invalid key is an error,
 * because what it names would otherwise go unchecked.
 */
async function loadRootConfigKey<T>(
	root: string,
	key: string,
	validate: (value: unknown, checks: ShapeChecks) => void,
	whole = false,
): Promise<RootConfigKey<T>> {
	const location = resolveConfigLocation(root, { walkUp: false });
	if (!location) return { errors: [] };

	const file = basename(location.configPath);
	let config: Record<string, unknown> | undefined;
	try {
		const mod = (await import(location.configPath)) as { default?: unknown };
		if (mod.default !== undefined) {
			config = evaluateConfigExport(
				mod.default,
				{ root: location.root, configDir: location.configDir },
				location.configPath,
			);
		}
	} catch (error) {
		return {
			warning: `Could not load ${file}, so its ${key} settings are not applied: ${getErrorMessage(error)}`,
			errors: [],
		};
	}

	const errors: string[] = [];
	const value = config?.[key];
	validate(value, createShapeChecks(errors));
	if (errors.length > 0) return { errors };
	return { config: (whole ? config : value) as T | undefined, errors: [] };
}

/** The root config's `typecheck` key, for `buncargo typecheck`. */
export function loadTypecheckConfig(root: string) {
	return loadRootConfigKey<TypecheckConfig>(
		root,
		"typecheck",
		validateTypecheckShape,
	);
}

/** The root config's `check` key, for `buncargo check`. */
export function loadCheckConfig(root: string) {
	return loadRootConfigKey<CheckConfig>(root, "check", validateCheckShape);
}

/**
 * The whole root config, with its `predeploy` key validated: `buncargo
 * predeploy` also reads `prisma`, `migrations` and `seed`.
 */
export function loadPredeployConfig(root: string) {
	return loadRootConfigKey<Record<string, unknown>>(
		root,
		"predeploy",
		validatePredeployShape,
		true,
	);
}
