import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CONFIG_FILENAMES, findMatchingUserConfig } from "../core/git-remote";
import { findMonorepoRoot } from "../core/ports";
import { configPathOverride } from "../core/runtime-flags";
import {
	getUserConfigsDir,
	isPathInside,
	resolveUserHome,
} from "../core/state-paths";

export const CONFIG_FILES: readonly string[] = CONFIG_FILENAMES;

export interface ResolvedConfigLocation {
	/** Canonical path of the config file to import. */
	readonly configPath: string;
	/** Canonical path of the active checkout / monorepo root. */
	readonly root: string;
	/** Directory containing {@link configPath}, passed as `ctx.configDir`. */
	readonly configDir: string;
	/**
	 * True when {@link configPath} lives outside {@link root}. External configs
	 * keep per-checkout state under `~/.buncargo/external/<hash>/` so zero
	 * files are written inside the target checkout.
	 */
	readonly external: boolean;
	/** Which discovery tier matched. */
	readonly source: "explicit" | "in-repo" | "user-config";
}

export interface ResolveConfigOptions {
	/** Explicit config path (e.g. from `--config` or `loadDevEnv({ configPath })`). */
	readonly configPath?: string;
	/** Environment variables to read `BUNCARGO_CONFIG` and `HOME` from. */
	readonly env?: NodeJS.ProcessEnv;
	/**
	 * Whether in-repo discovery walks up parent directories from `startDir`.
	 * Default `true`; pass `false` when `startDir` is already a resolved root.
	 */
	readonly walkUp?: boolean;
}

/** The config file's name directly in `root`, without walking up. */
export function findRootConfigFile(root: string): string | null {
	return CONFIG_FILES.find((file) => existsSync(join(root, file))) ?? null;
}

/** The nearest in-repo config file at or above `startDir`, or null outside any checkout. */
export function findConfigFile(startDir: string): string | null {
	let currentDir = resolve(startDir);

	while (true) {
		for (const file of CONFIG_FILES) {
			const configPath = join(currentDir, file);
			if (existsSync(configPath)) {
				return configPath;
			}
		}

		const parentDir = dirname(currentDir);
		if (parentDir === currentDir) {
			return null;
		}

		currentDir = parentDir;
	}
}

/**
 * Resolve the config file and checkout root for `startDir`, in precedence order:
 *
 * 1. Explicit `options.configPath` (`--config`) or `BUNCARGO_CONFIG` (throws if missing).
 * 2. In-repo `dev.config.ts` / `dev.config.js` via {@link findConfigFile}
 *    (always wins over `~/.buncargo/configs/`).
 * 3. User-level external config under `~/.buncargo/configs/` matched by the
 *    active checkout's Git remote.
 */
export function resolveConfigLocation(
	startDir: string,
	options: ResolveConfigOptions = {},
): ResolvedConfigLocation | null {
	const cwd = resolve(startDir);
	const env = options.env ?? process.env;
	const flagPath = options.configPath?.trim() || undefined;
	const envPath = flagPath === undefined ? configPathOverride(env) : undefined;
	const explicitRaw = flagPath ?? envPath;

	if (explicitRaw !== undefined) {
		const candidate = resolve(cwd, explicitRaw);
		if (!existsSync(candidate)) {
			const via = flagPath !== undefined ? "--config" : "BUNCARGO_CONFIG";
			throw new Error(`Config file not found (${via}): ${candidate}`);
		}
		const configPath = realpathSync(candidate);
		const configDir = dirname(configPath);
		const checkoutRoot = realpathSync(findMonorepoRoot(cwd));
		const external = !isPathInside(checkoutRoot, configPath);
		return {
			configPath,
			root: checkoutRoot,
			configDir,
			external,
			source: "explicit",
		};
	}

	const walkUp = options.walkUp ?? true;
	const foundInRepo = walkUp
		? findConfigFile(cwd)
		: (() => {
				const rootFile = findRootConfigFile(cwd);
				return rootFile ? join(cwd, rootFile) : null;
			})();
	if (foundInRepo) {
		const configPath = realpathSync(foundInRepo);
		const configDir = dirname(configPath);
		const root = realpathSync(findMonorepoRoot(configDir));
		return {
			configPath,
			root,
			configDir,
			external: false,
			source: "in-repo",
		};
	}

	const checkoutRoot = realpathSync(findMonorepoRoot(cwd));
	const configsDir = getUserConfigsDir(resolveUserHome(env));
	const userConfig = findMatchingUserConfig(checkoutRoot, configsDir);
	if (userConfig) {
		const configPath = realpathSync(userConfig);
		return {
			configPath,
			root: checkoutRoot,
			configDir: dirname(configPath),
			external: true,
			source: "user-config",
		};
	}

	return null;
}

/** Resolve once for commands that need both a checkout root and its config. */
export function requireConfigLocation(
	startDir: string,
	options?: ResolveConfigOptions,
): ResolvedConfigLocation {
	const location = resolveConfigLocation(startDir, options);
	if (!location) {
		throw new Error(
			"No config file found. Create dev.config.ts with: export default defineDevConfig({ ... })",
		);
	}
	return location;
}

/**
 * The checkout a command run from `startDir` belongs to, as `loadDevEnv`
 * resolves it: symlinks resolved, honoring `--config`, `BUNCARGO_CONFIG`,
 * in-repo `dev.config.*`, and `~/.buncargo/configs/`. Undefined outside any
 * configured checkout.
 */
export function findCheckoutRoot(
	startDir: string,
	options: ResolveConfigOptions = {},
): string | undefined {
	return resolveConfigLocation(startDir, options)?.root;
}
