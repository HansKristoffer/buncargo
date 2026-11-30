/**
 * The Node a checkout asks for (`.nvmrc`, `.node-version`) and where it is
 * installed: the version managers' own directories (nvm, fnm, Volta, mise,
 * asdf), read with `readdir`, never by running `node --version` per install.
 *
 * Owner of the `node: "project"` setting's decision. `child-env.ts` puts the
 * chosen `bin` first on a child's `PATH`.
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { typedSwitch } from "hanzio";
import type { NodeInstall, NodeManager, ProjectNode } from "../types";
import { readNodePin } from "./package-manager";
import { compareVersions } from "./version";

/** What a pin file asks for, in a form an install can be matched against. */
export type NodeRequest =
	| { readonly kind: "version"; readonly parts: readonly number[] }
	/** `lts/*` (`major` absent) or `lts/<codename>`. */
	| { readonly kind: "lts"; readonly major?: number }
	/** `node`, `stable`, `latest`, `current`: the newest installed. */
	| { readonly kind: "latest" };

/** The variables the lookup reads: `HOME` and each manager's override of its directory. */
export type NodeLookupEnv = Readonly<NodeJS.ProcessEnv>;

/** LTS codenames nvm and fnm accept after `lts/`, by major. */
const LTS_CODENAMES: Readonly<Record<string, number>> = {
	argon: 4,
	boron: 6,
	carbon: 8,
	dubnium: 10,
	erbium: 12,
	fermium: 14,
	gallium: 16,
	hydrogen: 18,
	iron: 20,
	jod: 22,
	krypton: 24,
};

/**
 * Parse a pin: `v22`, `22`, `22.21`, `22.21.0`, `lts/*`, `lts/jod`, `node`.
 * `undefined` for anything else (ranges, `system`, an unknown codename).
 */
export function parseNodeRequest(spec: string): NodeRequest | undefined {
	const text = spec.trim().toLowerCase();
	const numeric = /^v?(\d+(?:\.\d+){0,2})$/.exec(text);
	if (numeric?.[1]) {
		return { kind: "version", parts: numeric[1].split(".").map(Number) };
	}

	if (text === "lts/*" || text === "lts") return { kind: "lts" };
	const codename = /^lts\/([a-z]+)$/.exec(text)?.[1];
	if (codename) {
		const major = LTS_CODENAMES[codename];
		return major === undefined ? undefined : { kind: "lts", major };
	}

	const latest = ["node", "stable", "latest", "current"].includes(text);
	return latest ? { kind: "latest" } : undefined;
}

/** Whether `version` (`22.23.5`) satisfies `request`. */
export function satisfiesNodeRequest(
	version: string,
	request: NodeRequest,
): boolean {
	const parts = version.split(".").map(Number);
	const major = parts[0];
	return typedSwitch(request, "kind", {
		version: ({ parts: wanted }) =>
			wanted.every((part, index) => parts[index] === part),
		// Even majors become LTS; which is newest is decided by what is installed.
		lts: ({ major: wanted }) =>
			wanted === undefined ? major % 2 === 0 : major === wanted,
		latest: () => true,
	});
}

/** Each manager's directory of installs, and how an entry's name reads as a version. */
function managerRoots(
	env: NodeLookupEnv,
	platform: NodeJS.Platform,
): ReadonlyArray<{
	manager: NodeManager;
	dir: string;
	binOf: (entry: string) => string;
}> {
	const home = env.HOME ?? "";
	const dataHome = env.XDG_DATA_HOME || join(home, ".local", "share");
	const fnmDirs = env.FNM_DIR
		? [env.FNM_DIR]
		: [
				join(dataHome, "fnm"),
				...(platform === "darwin"
					? [join(home, "Library", "Application Support", "fnm")]
					: []),
				join(home, ".fnm"),
			];
	const plainBin = (dir: string) => (entry: string) => join(dir, entry, "bin");

	const nvmDir = join(env.NVM_DIR || join(home, ".nvm"), "versions", "node");
	const voltaDir = join(
		env.VOLTA_HOME || join(home, ".volta"),
		"tools",
		"image",
		"node",
	);
	const miseDir = join(
		env.MISE_DATA_DIR || join(dataHome, "mise"),
		"installs",
		"node",
	);
	const asdfDir = join(
		env.ASDF_DATA_DIR || join(home, ".asdf"),
		"installs",
		"nodejs",
	);
	return [
		{ manager: "nvm", dir: nvmDir, binOf: plainBin(nvmDir) },
		...fnmDirs.map((root) => {
			const dir = join(root, "node-versions");
			return {
				manager: "fnm" as const,
				dir,
				binOf: (entry: string) => join(dir, entry, "installation", "bin"),
			};
		}),
		{ manager: "volta", dir: voltaDir, binOf: plainBin(voltaDir) },
		{ manager: "mise", dir: miseDir, binOf: plainBin(miseDir) },
		{ manager: "asdf", dir: asdfDir, binOf: plainBin(asdfDir) },
	];
}

const FULL_VERSION = /^v?(\d+\.\d+\.\d+)$/;

/**
 * Every Node installed under a version manager, and the managers that have a
 * directory at all (for an install hint). One `readdir` per manager; an entry
 * that is not a full version (mise's `22` alias, `.downloads`) is skipped.
 */
export function listNodeInstalls(
	env: NodeLookupEnv,
	platform: NodeJS.Platform = process.platform,
): { installs: NodeInstall[]; managers: NodeManager[] } {
	const installs: NodeInstall[] = [];
	const managers: NodeManager[] = [];
	for (const { manager, dir, binOf } of managerRoots(env, platform)) {
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			continue;
		}
		if (!managers.includes(manager)) managers.push(manager);
		for (const entry of entries) {
			const version = FULL_VERSION.exec(entry)?.[1];
			if (version) installs.push({ version, binDir: binOf(entry), manager });
		}
	}
	return { installs, managers };
}

/**
 * The newest install that satisfies `request`, among those whose `node` is
 * there (an interrupted install leaves a directory without one). Ties go to
 * the manager listed first.
 */
export function pickNodeInstall(
	installs: readonly NodeInstall[],
	request: NodeRequest,
	hasNode: (binDir: string) => boolean,
): NodeInstall | undefined {
	const matching = installs
		.filter((install) => satisfiesNodeRequest(install.version, request))
		.sort((a, b) => compareVersions(b.version, a.version));
	return matching.find((install) => hasNode(install.binDir));
}

/** The command that installs what `request` asks for with `manager`. */
export function nodeInstallCommand(
	manager: NodeManager,
	request: NodeRequest,
): string {
	const ltsMajor = request.kind === "lts" ? request.major : undefined;
	const wanted =
		request.kind === "version"
			? request.parts.join(".")
			: ltsMajor === undefined
				? undefined
				: String(ltsMajor);
	// What `wanted` is when the pin names no version: the newest LTS or release.
	const alias = request.kind === "lts" ? "lts" : "latest";
	return typedSwitch(manager, {
		nvm: () => `nvm install ${wanted ?? (alias === "lts" ? "--lts" : "node")}`,
		fnm: () => `fnm install ${wanted ?? `--${alias}`}`,
		volta: () => `volta install node@${wanted ?? alias}`,
		mise: () => `mise install node@${wanted ?? alias}`,
		asdf: () => `asdf install nodejs latest${wanted ? `:${wanted}` : ""}`,
	});
}

/**
 * Resolve `node: "project"` for the checkout at `root`: read its pin, list the
 * installs, pick the newest match. Cheap enough for every start: two file
 * reads, a `readdir` per manager, one `existsSync` per candidate tried.
 */
export function resolveProjectNode(
	root: string,
	env: NodeLookupEnv,
	platform: NodeJS.Platform = process.platform,
): ProjectNode {
	const pin = readNodePin(root);
	if (!pin) {
		return {
			problem:
				'node: "project" is set, but the checkout has no .nvmrc or .node-version; apps run on the `node` from PATH',
		};
	}

	const request = parseNodeRequest(pin.spec);
	if (!request) {
		return {
			pin,
			problem: `${pin.source} asks for "${pin.spec}", which buncargo cannot match (it reads 22, v22, 22.21, 22.21.0, lts/*, lts/<codename> and node); apps run on the \`node\` from PATH`,
		};
	}

	const { installs, managers } = listNodeInstalls(env, platform);
	const install = pickNodeInstall(installs, request, (binDir) =>
		existsSync(join(binDir, "node")),
	);
	if (install) return { pin, install };

	const searched =
		managers.length > 0 ? managers.join(", ") : "nvm, fnm, Volta, mise or asdf";
	const fix = managers[0]
		? `; run \`${nodeInstallCommand(managers[0], request)}\``
		: "";
	return {
		pin,
		problem: `No Node ${pin.spec} (${pin.source}) installed under ${searched}; apps run on the \`node\` from PATH${fix}`,
	};
}

/** How a chosen install reads in output: `Node 22.23.5 (nvm, .nvmrc 22)`. */
export function describeNodeInstall(
	install: NodeInstall,
	pin: { spec: string; source: string } | undefined,
): string {
	const asked = pin ? `, ${pin.source} ${pin.spec}` : "";
	return `Node ${install.version} (${install.manager}${asked})`;
}
