import { existsSync } from "node:fs";
import { join } from "node:path";
import type { SetupCheck } from "../types";
import { childProcessEnv } from "./child-env";
import { sharedRead } from "./read-scope";
import { lookupOnPath } from "./tool-binary";
import { isVersionInRange, parseVersion } from "./version";

/**
 * The CLI an integration drives (`shopify`, `supabase`, `firebase`): which
 * binary, which version, and whether that version is one the integration is
 * tested against.
 */
export interface CliTool {
	/**
	 * The binary to run: the first `node_modules/.bin/<name>` in `dirs`, so
	 * every checkout runs its pinned version, then `PATH`, then the bare name.
	 * Absolute when it can be: the run registry records it for the sweep, which
	 * runs it from a different environment.
	 */
	resolve(dirs: readonly string[]): string;
	/** Whether {@link resolve} finds a binary rather than falling back to the bare name. */
	installed(dirs: readonly string[]): boolean;
	/** The version `bin` reports, or undefined when it cannot run. */
	version(bin: string, cwd: string): Promise<string | undefined>;
	/** Warns when the version cannot be read or is outside the tested range. */
	testedVersionCheck(
		label: string,
		overrides?: {
			/** The binary, when not the one {@link resolve} finds in the root. */
			bin: (root: string) => string;
			/** The version without running the binary, when that is known. */
			installedVersion: (root: string) => string | undefined;
		},
	): SetupCheck;
	/** The environment every run of this CLI gets. */
	env(): NodeJS.ProcessEnv;
}

/**
 * Bounds a version probe nobody watches. A Node CLI's cold start on a loaded
 * machine (Firebase's is the slowest) stays well inside it.
 */
const VERSION_TIMEOUT_MS = 30_000;

/**
 * Translate a full child environment (e.g. from `cliTool.env()`) into
 * `execAsync`'s `{ env, unsetEnv }` options so variables intentionally omitted
 * from `raw` are never resurrected from `process.env`.
 */
export function execEnvOverrides(raw: NodeJS.ProcessEnv): {
	env: Record<string, string>;
	unsetEnv: string[];
} {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (value !== undefined) env[key] = value;
	}
	const unsetEnv = Object.keys(process.env).filter(
		(key) => raw[key] === undefined,
	);
	return { env, unsetEnv };
}

export function cliTool(options: {
	name: string;
	/** Arguments that print the version: `["--version"]`, or `["version"]`. */
	versionArgs: readonly string[];
	/** Versions the integration is tested against: at least `min`, below `below`. */
	tested: { readonly min: string; readonly below: string };
	/**
	 * Every run's environment. Passed explicitly: Bun's default is the
	 * environment this process started with, which misses whatever the config
	 * set since. Default: `childProcessEnv()`.
	 */
	env?: () => NodeJS.ProcessEnv;
}): CliTool {
	const { name, versionArgs, tested } = options;
	const env = options.env ?? childProcessEnv;

	const find = (dirs: readonly string[]) => {
		for (const dir of dirs) {
			const local = join(dir, "node_modules", ".bin", name);
			if (existsSync(local)) return local;
		}
		return lookupOnPath(name, env());
	};

	const tool: CliTool = {
		resolve: (dirs) => find(dirs) ?? name,
		installed: (dirs) => find(dirs) !== undefined,
		async version(bin, cwd) {
			try {
				// Lazy-loaded so integration config evaluation never pulls process
				// supervision modules into the startup import graph.
				const { execAsync } = await import("./process/exec");
				const result = await execAsync(
					[bin, ...versionArgs],
					cwd,
					{},
					{
						...execEnvOverrides(env()),
						timeoutMs: VERSION_TIMEOUT_MS,
						throwOnError: false,
					},
				);
				if (result.exitCode !== 0) return undefined;
				return parseVersion(result.stdout);
			} catch {
				return undefined;
			}
		},
		testedVersionCheck: (label, overrides) => ({
			name: `${label} CLI version is tested`,
			fast: false,
			severity: "warning",
			check: async ({ root }) => {
				const bin = overrides?.bin(root) ?? tool.resolve([root]);
				const version =
					overrides?.installedVersion(root) ??
					(await sharedRead(`${name}:version:${root}:${bin}`, () =>
						tool.version(bin, root),
					));
				if (!version) {
					const command = [name, ...versionArgs].join(" ");
					return { ok: false, detail: `\`${command}\` failed` };
				}

				return (
					isVersionInRange(version, tested.min, tested.below) || {
						ok: false,
						detail: `${label} CLI ${version} is outside the tested range (${tested.min} and newer, below ${tested.below})`,
					}
				);
			},
		}),
		env,
	};
	return tool;
}

/**
 * Each of `values` again under every prefix, for browser code that only sees
 * prefixed variables (`VITE_`, `NEXT_PUBLIC_`, `EXPO_PUBLIC_`).
 */
export function publicEnvCopies(
	values: Readonly<Record<string, string | undefined>>,
	prefix: string | readonly string[] | undefined,
): Record<string, string> {
	const prefixes = typeof prefix === "string" ? [prefix] : (prefix ?? []);

	return Object.fromEntries(
		prefixes.flatMap((each) =>
			Object.entries(values).flatMap(([name, value]) =>
				value === undefined ? [] : [[`${each}${name}`, value]],
			),
		),
	);
}
