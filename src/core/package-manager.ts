/**
 * Package manager detection and `pnpm-workspace.yaml` parsing.
 *
 * Single concern owner for deciding how a checkout installs dependencies and
 * runs package scripts across Bun, pnpm, Yarn and npm repositories.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isOneOf, isRecord } from "hanzio";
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
	return readJsonDocumentSync(join(dir, "package.json"), isRecord);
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

/** What differs between the package managers; commands are argv words. */
interface PackageManagerCommands {
	readonly lockfile: string;
	readonly configFiles: readonly string[];
	readonly frozenInstall: readonly string[];
	readonly addDev: readonly string[];
	readonly run: readonly string[];
	readonly exec: readonly string[];
	/** `exec` as a person types it, when that differs. */
	readonly execDisplay?: string;
}

const COMMANDS: Readonly<Record<PackageManagerName, PackageManagerCommands>> = {
	bun: {
		lockfile: "bun.lock",
		configFiles: [".npmrc"],
		frozenInstall: ["bun", "install", "--frozen-lockfile"],
		addDev: ["bun", "add", "-d"],
		run: ["bun", "run"],
		exec: ["bun", "x", "--no-install"],
		execDisplay: "bunx --no-install",
	},
	pnpm: {
		lockfile: "pnpm-lock.yaml",
		configFiles: [".npmrc"],
		frozenInstall: ["pnpm", "install", "--frozen-lockfile"],
		addDev: ["pnpm", "add", "-D"],
		run: ["pnpm", "run"],
		exec: ["pnpm", "exec"],
	},
	yarn: {
		lockfile: "yarn.lock",
		configFiles: [".npmrc", ".yarnrc.yml"],
		frozenInstall: ["yarn", "install", "--frozen-lockfile"],
		addDev: ["yarn", "add", "-D"],
		run: ["yarn", "run"],
		exec: ["yarn"],
	},
	npm: {
		lockfile: "package-lock.json",
		configFiles: [".npmrc"],
		frozenInstall: ["npm", "ci"],
		addDev: ["npm", "install", "-D"],
		run: ["npm", "run"],
		exec: ["npm", "exec", "--no", "--"],
	},
};

/** Every lockfile looked for, in order: Bun's older binary one too. */
const LOCKFILES: readonly (readonly [string, PackageManagerName])[] = [
	["bun.lock", "bun"],
	["bun.lockb", "bun"],
	["pnpm-lock.yaml", "pnpm"],
	["yarn.lock", "yarn"],
	["package-lock.json", "npm"],
];

/** argv for `words`: `bun` is the Bun running this, whatever `PATH` has. */
function argv(words: readonly string[]): string[] {
	const [program = "", ...args] = words;
	return [program === "bun" ? process.execPath : program, ...args];
}

function packageManagerSpec(
	name: PackageManagerName,
	lockfile = COMMANDS[name].lockfile,
): PackageManagerSpec {
	const { configFiles, frozenInstall, addDev, run, exec, execDisplay } =
		COMMANDS[name];
	return {
		name,
		lockfile,
		configFiles,
		installCommand: `${name} install`,
		frozenInstallDisplay: frozenInstall.join(" "),
		frozenInstallArgs: () => argv(frozenInstall),
		addDevCommand: (pkg) => [...addDev, pkg].join(" "),
		runScriptArgs: (script) => argv([...run, script]),
		execArgs: (bin, args) => argv([...exec, bin, ...args]),
		execDisplay: (bin, args) =>
			[execDisplay ?? exec.join(" "), bin, ...args].join(" "),
	};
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
	for (const [name, manager] of LOCKFILES) {
		const path = join(dir, name);
		if (existsSync(path)) {
			return { path, name, manager: packageManagerSpec(manager, name) };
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
	return isOneOf(["bun", "pnpm", "yarn", "npm"], name) ? name : undefined;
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

	const fromManifest = parsePackageManagerField(
		readPackageJson(dir)?.packageManager,
	);
	return packageManagerSpec(fromManifest ?? "bun");
}

/** Positive `packages` patterns of a `pnpm-workspace.yaml`, or `undefined`. */
export function parsePnpmWorkspacePackages(
	content: string,
): string[] | undefined {
	const document: unknown = Bun.YAML.parse(content);
	const packages = isRecord(document) ? document.packages : undefined;
	if (!Array.isArray(packages)) return undefined;
	const patterns = packages.filter(
		(entry): entry is string =>
			typeof entry === "string" && entry.length > 0 && !entry.startsWith("!"),
	);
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
