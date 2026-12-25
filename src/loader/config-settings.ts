import { basename } from "node:path";
import { getErrorMessage, isRecord } from "hanzio";
import {
	validateCheckShape,
	validateSupplementShapes,
	validateTypecheckShape,
} from "../config/validation/config-shapes";
import {
	createShapeChecks,
	type ShapeChecks,
} from "../config/validation/shape-checks";
import type { AnyDevConfig, CheckConfig, TypecheckConfig } from "../types";
import { importConfigExport } from "./evaluate-config";
import { resolveConfigLocation } from "./find-config-file";

export interface RootConfigKey<T> {
	config?: T;
	/** Set when the config would not load; the key's defaults apply. */
	warning?: string;
	errors: string[];
}

/**
 * One key of the root config, for a command that needs no dev environment
 * (`typecheck`, `check`, `predeploy`), so only the module is imported.
 *
 * A config that does not load is a warning, because the config's own typecheck
 * reports what is wrong with it; an invalid key is an error, because what it
 * names would otherwise go unchecked.
 */
async function loadRootConfigKey<T>(
	root: string,
	key: string,
	validate: (value: unknown, checks: ShapeChecks) => void,
	read = (config: Record<string, unknown>): unknown => config[key],
): Promise<RootConfigKey<T>> {
	const location = resolveConfigLocation(root, { walkUp: false });
	if (!location) return { errors: [] };

	const file = basename(location.configPath);
	let config: Record<string, unknown> | undefined;
	try {
		config = await importConfigExport(location);
	} catch (error) {
		return {
			warning: `Could not load ${file}, so its ${key} settings are not applied: ${getErrorMessage(error)}`,
			errors: [],
		};
	}

	const errors: string[] = [];
	const value = config && read(config);
	validate(value, createShapeChecks(errors));
	if (errors.length > 0) return { errors };
	return { config: value as T | undefined, errors: [] };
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

/** What predeploy reads from the root config. */
export type PredeployInputs = Pick<
	AnyDevConfig,
	"predeploy" | "prisma" | "migrations" | "seed"
>;

/** The root config's keys `buncargo predeploy` reads; the others are not checked. */
export function loadPredeployConfig(root: string) {
	return loadRootConfigKey<PredeployInputs>(
		root,
		"predeploy",
		(inputs, checks) => {
			if (isRecord(inputs)) validateSupplementShapes(inputs, checks);
		},
		({ predeploy, prisma, migrations, seed }) => ({
			predeploy,
			prisma,
			migrations,
			seed,
		}),
	);
}
