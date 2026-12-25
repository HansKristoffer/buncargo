import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CONFIG_FILENAMES, findMatchingUserConfig } from "../core/git-remote";
import { findMonorepoRoot } from "../core/ports";
import { configPathOverride } from "../core/runtime-flags";
import { getUserConfigsDir, isPathInside } from "../core/state-paths";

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
}

export interface ResolveConfigOptions {
	/** Explicit config path (e.g. from `--config` or `loadDevEnv({ configPath })`). */
	readonly configPath?: string;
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

/** The nearest in-repo config file at or above `startDir` (only in it without `walkUp`), or null. */
export function findConfigFile(startDir: string, walkUp = true): string | null {
	let dir = resolve(startDir);
	for (;;) {
		const file = findRootConfigFile(dir);
		if (file) return join(dir, file);

		const parent = dirname(dir);
		if (!walkUp || parent === dir) return null;
		dir = parent;
	}
}

/** The location of `configFile` for the checkout `rootDir`, symlinks resolved. */
function locate(
	configFile: string,
	rootDir: string,
	external?: boolean,
): ResolvedConfigLocation {
	const configPath = realpathSync(configFile);
	const root = realpathSync(rootDir);
	return {
		configPath,
		root,
		configDir: dirname(configPath),
		external: external ?? !isPathInside(root, configPath),
	};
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
	const flagPath = options.configPath?.trim() || undefined;
	const explicitPath = flagPath ?? configPathOverride();
	if (explicitPath !== undefined) {
		const configFile = resolve(cwd, explicitPath);
		if (!existsSync(configFile)) {
			const via = flagPath !== undefined ? "--config" : "BUNCARGO_CONFIG";
			throw new Error(`Config file not found (${via}): ${configFile}`);
		}
		return locate(configFile, findMonorepoRoot(cwd));
	}

	const inRepo = findConfigFile(cwd, options.walkUp);
	if (inRepo) {
		// From the file itself: a symlinked config belongs to the checkout it is in.
		const configDir = dirname(realpathSync(inRepo));
		return locate(inRepo, findMonorepoRoot(configDir), false);
	}

	const root = realpathSync(findMonorepoRoot(cwd));
	const userConfig = findMatchingUserConfig(root, getUserConfigsDir());
	// External even for a checkout that holds `~/.buncargo` itself.
	return userConfig ? locate(userConfig, root, true) : null;
}

/** Resolve once for commands that need both a checkout root and its config. */
export function requireConfigLocation(
	startDir: string,
	options?: ResolveConfigOptions,
): ResolvedConfigLocation {
	const location = resolveConfigLocation(startDir, options);
	if (!location) {
		throw new Error(
			"No config file found. Run this inside a checkout with a dev.config.ts, or create one with: export default defineDevConfig({ ... })",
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
export function findCheckoutRoot(startDir: string): string | undefined {
	return resolveConfigLocation(startDir)?.root;
}
