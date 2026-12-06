/**
 * Package manager detection and `pnpm-workspace.yaml` parsing.
 *
 * Single concern owner for deciding how a checkout installs dependencies and
 * runs package scripts across Bun, pnpm, Yarn and npm repositories.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord, typedSwitch } from "hanzio";
import { readJsonDocumentSync } from "./registry-file";

/** The `package.json` fields buncargo reads; each still needs its own check. */
export interface PackageJson {
	readonly name?: unknown;
	readonly version?: unknown;
	readonly bin?: unknown;
	readonly scripts?: unknown;
	readonly workspaces?: unknown;
	readonly packageManager?: unknown;
	readonly dependencies?: unknown;
	readonly devDependencies?: unknown;
	readonly optionalDependencies?: unknown;
	readonly peerDependencies?: unknown;
}

/** `dir/package.json` as an object, or undefined when missing or unreadable. */
export function readPackageJson(dir: string): PackageJson | undefined {
	return readJsonDocumentSync(join(dir, "package.json"), (value) =>
		isRecord(value) ? value : undefined,
	);
}

export type PackageManagerName = "bun" | "pnpm" | "yarn" | "npm";

export interface PackageManagerSpec {
	readonly name: PackageManagerName;
	readonly lockfile: string;
	readonly installCommand: string;
	readonly frozenInstallDisplay: string;
	/** Config files it reads in the install's directory that expand `${VAR}` from the environment. */
	readonly configFiles: readonly string[];
	frozenInstallArgs(): string[];
	addDevCommand(pkg: string): string;
	runScriptArgs(script: string): string[];
	/** Run an installed package binary, never downloading one (`pnpm exec firebase …`). */
	execArgs(bin: string, args: readonly string[]): string[];
	/** {@link execArgs} as a person would type it. */
	execDisplay(bin: string, args: readonly string[]): string;
}

export interface DetectedLockfile {
	readonly path: string;
	readonly name: string;
	readonly manager: PackageManagerSpec;
}

const LOCKFILES: readonly {
	readonly file: string;
	readonly manager: PackageManagerName;
}[] = [
	{ file: "bun.lock", manager: "bun" },
	{ file: "bun.lockb", manager: "bun" },
	{ file: "pnpm-lock.yaml", manager: "pnpm" },
	{ file: "yarn.lock", manager: "yarn" },
	{ file: "package-lock.json", manager: "npm" },
];

const DEFAULT_LOCKFILE: Record<PackageManagerName, string> = {
	bun: "bun.lock",
	pnpm: "pnpm-lock.yaml",
	yarn: "yarn.lock",
	npm: "package-lock.json",
};

/** Build the command table for a package manager. */
function packageManagerSpec(
	name: PackageManagerName,
	lockfile = DEFAULT_LOCKFILE[name],
): PackageManagerSpec {
	return typedSwitch(name, {
		bun: () => ({
			name: "bun" as const,
			lockfile,
			configFiles: [".npmrc"],
			installCommand: "bun install",
			frozenInstallDisplay: "bun install --frozen-lockfile",
			frozenInstallArgs: () => [
				process.execPath,
				"install",
				"--frozen-lockfile",
			],
			addDevCommand: (pkg) => `bun add -d ${pkg}`,
			runScriptArgs: (script) => [process.execPath, "run", script],
			execArgs: (bin, args) => [
				process.execPath,
				"x",
				"--no-install",
				bin,
				...args,
			],
			execDisplay: (bin, args) => ["bunx --no-install", bin, ...args].join(" "),
		}),
		pnpm: () => ({
			name: "pnpm" as const,
			lockfile,
			configFiles: [".npmrc"],
			installCommand: "pnpm install",
			frozenInstallDisplay: "pnpm install --frozen-lockfile",
			frozenInstallArgs: () => ["pnpm", "install", "--frozen-lockfile"],
			addDevCommand: (pkg) => `pnpm add -D ${pkg}`,
			runScriptArgs: (script) => ["pnpm", "run", script],
			execArgs: (bin, args) => ["pnpm", "exec", bin, ...args],
			execDisplay: (bin, args) => ["pnpm exec", bin, ...args].join(" "),
		}),
		yarn: () => ({
			name: "yarn" as const,
			lockfile,
			configFiles: [".npmrc", ".yarnrc.yml"],
			installCommand: "yarn install",
			frozenInstallDisplay: "yarn install --frozen-lockfile",
			frozenInstallArgs: () => ["yarn", "install", "--frozen-lockfile"],
			addDevCommand: (pkg) => `yarn add -D ${pkg}`,
			runScriptArgs: (script) => ["yarn", "run", script],
			execArgs: (bin, args) => ["yarn", bin, ...args],
			execDisplay: (bin, args) => ["yarn", bin, ...args].join(" "),
		}),
		npm: () => ({
			name: "npm" as const,
			lockfile,
			configFiles: [".npmrc"],
			installCommand: "npm install",
			frozenInstallDisplay: "npm ci",
			frozenInstallArgs: () => ["npm", "ci"],
			addDevCommand: (pkg) => `npm install -D ${pkg}`,
			runScriptArgs: (script) => ["npm", "run", script],
			execArgs: (bin, args) => ["npm", "exec", "--no", "--", bin, ...args],
			execDisplay: (bin, args) => ["npm exec --no --", bin, ...args].join(" "),
		}),
	});
}

/** A config file whose `${VAR}` references name variables the environment lacks. */
export interface UnsetConfigVariables {
	readonly file: string;
	readonly names: readonly string[];
}

/**
 * `${NAME}` references without a fallback, outside comments. npm, pnpm, Yarn
 * and Bun all accept `${NAME?}` (empty when unset) or `${NAME:-default}` /
 * `${NAME-default}` (Yarn, pnpm) as optional, and `\${…}` as literal text.
 */
export function requiredConfigVariables(content: string): string[] {
	const names = new Set<string>();
	for (const line of content.split(/\r?\n/)) {
		const trimmed = line.trimStart();
		if (trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
		for (const match of line.matchAll(
			/(\\?)\$\{([A-Za-z_][A-Za-z0-9_]*)([^}]*)\}/g,
		)) {
			const [, escaped, name, modifier] = match;
			if (escaped || modifier || !name) continue;
			names.add(name);
		}
	}
	return [...names];
}

/**
 * The checkout's config files for an install in `dir` that reference unset or
 * empty variables. A registry token that is not exported fails the install
 * halfway, after pnpm has unlinked packages it was about to relink, so this is
 * asked before it starts.
 *
 * Not the user's `~/.npmrc`: it often names tokens for registries this project
 * never uses, and an unset one there only makes the install warn.
 */
export function unsetConfigVariables(
	dir: string,
	manager: PackageManagerSpec,
	env: NodeJS.ProcessEnv = process.env,
): UnsetConfigVariables[] {
	const unset: UnsetConfigVariables[] = [];
	for (const file of manager.configFiles.map((name) => join(dir, name))) {
		let content: string;
		try {
			content = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		const names = requiredConfigVariables(content).filter((name) => !env[name]);
		if (names.length > 0) unset.push({ file, names });
	}
	return unset;
}

/** First known lockfile directly in `dir`, or `undefined` when none exists. */
export function findLockfile(dir: string): DetectedLockfile | undefined {
	for (const entry of LOCKFILES) {
		const path = join(dir, entry.file);
		if (existsSync(path)) {
			return {
				path,
				name: entry.file,
				manager: packageManagerSpec(entry.manager, entry.file),
			};
		}
	}
	return undefined;
}

/** Parse a `package.json` `"packageManager"` field (`"pnpm@10.12.4"` -> `"pnpm"`). */
export function parsePackageManagerField(
	value: unknown,
): PackageManagerName | undefined {
	if (typeof value !== "string") return undefined;
	const name = value.trim().split("@")[0]?.toLowerCase();
	if (name === "bun" || name === "pnpm" || name === "yarn" || name === "npm") {
		return name;
	}
	return undefined;
}

function readPackageManagerFromManifest(
	dir: string,
): PackageManagerName | undefined {
	const pkgPath = join(dir, "package.json");
	if (!existsSync(pkgPath)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
		return isRecord(parsed)
			? parsePackageManagerField(parsed.packageManager)
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * Detect the package manager for `dir`: lockfile first, then
 * `pnpm-workspace.yaml`, then `package.json` `packageManager`, else Bun.
 */
export function detectPackageManager(dir: string): PackageManagerSpec {
	const lockfile = findLockfile(dir);
	if (lockfile) return lockfile.manager;

	if (existsSync(join(dir, "pnpm-workspace.yaml"))) {
		return packageManagerSpec("pnpm");
	}

	const fromManifest = readPackageManagerFromManifest(dir);
	if (fromManifest) return packageManagerSpec(fromManifest);

	return packageManagerSpec("bun");
}

/**
 * Extract positive workspace glob patterns from `pnpm-workspace.yaml`'s
 * `packages:` list. Pure, zero external YAML dependencies.
 */
export function parsePnpmWorkspacePackages(
	content: string,
): string[] | undefined {
	const patterns: string[] = [];
	let inPackages = false;
	let listIndent: number | undefined;

	for (const rawLine of content.split(/\r?\n/)) {
		if (rawLine.trimStart().startsWith("#")) continue;
		const uncommented = rawLine.replace(/\s+#.*$/, "");
		if (!uncommented.trim()) continue;

		if (!inPackages) {
			if (/^packages\s*:\s*$/.test(uncommented.trim())) {
				inPackages = true;
				continue;
			}
			const inline = /^packages\s*:\s*\[([^\]]*)\]\s*$/.exec(
				uncommented.trim(),
			);
			if (inline?.[1] !== undefined) {
				const items = inline[1]
					.split(",")
					.map((entry) => entry.trim().replace(/^["']|["']$/g, ""))
					.filter((entry) => entry.length > 0 && !entry.startsWith("!"));
				return items.length > 0 ? items : undefined;
			}
			continue;
		}

		const itemMatch = /^([ \t]*)-\s+(.+?)\s*$/.exec(uncommented);
		if (itemMatch) {
			const indent = itemMatch[1]?.length ?? 0;
			if (listIndent === undefined) listIndent = indent;
			if (indent < listIndent) break;
			const rawValue = (itemMatch[2] ?? "").replace(/^["']|["']$/g, "").trim();
			if (rawValue && !rawValue.startsWith("!")) {
				patterns.push(rawValue);
			}
			continue;
		}

		// A new top-level key ends the `packages:` list.
		if (!/^[ \t]/.test(uncommented)) break;
	}

	return patterns.length > 0 ? patterns : undefined;
}

/** Read positive workspace patterns from `<dir>/pnpm-workspace.yaml`, or `undefined`. */
export function readPnpmWorkspacePackages(dir: string): string[] | undefined {
	const path = join(dir, "pnpm-workspace.yaml");
	if (!existsSync(path)) return undefined;
	try {
		return parsePnpmWorkspacePackages(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
}
