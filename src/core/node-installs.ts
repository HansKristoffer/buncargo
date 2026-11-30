/**
 * The Node a checkout asks for (`.nvmrc`, `.node-version`) and where it is
 * installed: the version managers' own directories (nvm, fnm, Volta, mise,
 * asdf), read with `readdir`, never by running `node --version` per install.
 *
 * Owner of the `node: "project"` setting's decision. `child-env.ts` puts the
 * chosen `bin` first on a child's `PATH`.
 */

import {
	closeSync,
	existsSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
} from "node:fs";
import { basename, join } from "node:path";
import { typedSwitch } from "hanzio";
import type { NodeInstall, NodeManager, NodePin, ProjectNode } from "../types";
import { sharedRead } from "./read-scope";
import { lookupOnPath } from "./tool-binary";
import { compareVersions } from "./version";

const NODE_PIN_FILES = [".nvmrc", ".node-version"] as const;
const NUMERIC_NODE_PIN = /^v?(\d+(?:\.\d+){0,2})$/;

/**
 * The first meaningful line of `<dir>/.nvmrc`, else `<dir>/.node-version`, as
 * written (`v22`, `22.21`, `lts/*`), with the file it came from.
 */
export function readNodePin(dir: string): NodePin | undefined {
	for (const file of NODE_PIN_FILES) {
		const spec = readPinLine(join(dir, file));
		if (spec) return { spec, source: file };
	}
	return undefined;
}

/** The first line of `path` that is neither blank nor a comment. */
function readPinLine(path: string): string | undefined {
	if (!existsSync(path)) return undefined;
	try {
		return readFileSync(path, "utf8")
			.split(/\r?\n/)
			.map((line) => line.trim())
			.find((line) => line && !line.startsWith("#"));
	} catch {
		// Unreadable: as if it were not there.
		return undefined;
	}
}

/** Extract `major.minor.patch` from `node --version` output (`v22.14.0`). */
export function parseNodeVersionOutput(output: string): string | undefined {
	const match = /v?(\d+\.\d+\.\d+)/.exec(output.trim());
	return match?.[1];
}

/** Bounds `node --version`, so a broken shim never hangs a check. */
const NODE_VERSION_TIMEOUT_MS = 5_000;

/** Each `node` binary's version, asked once per process: it does not change under a run. */
const nodeVersions = new Map<string, Promise<string | undefined>>();

/**
 * `node --version` of the `node` on `env`'s `PATH` (`22.14.0`): the Node an
 * app, and the Firebase CLI, run on without `node: "project"`.
 */
export function detectNodeVersion(
	env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
	const nodeBin = lookupOnPath("node", env);
	if (!nodeBin) return Promise.resolve(undefined);

	let version = nodeVersions.get(nodeBin);
	if (!version) {
		version = readNodeVersion(nodeBin, env);
		nodeVersions.set(nodeBin, version);
		void version.then((answer) => {
			if (answer) knownVersions.set(nodeBin, answer);
		});
	}
	return version;
}

/** Each `node` binary's version once known, for a caller that cannot wait. */
const knownVersions = new Map<string, string>();

/** Record `nodeBin`'s version, known without asking it (`node: "project"`'s install). */
export function rememberNodeVersion(nodeBin: string, version: string): void {
	knownVersions.set(nodeBin, version);
}

/**
 * The version of the `node` on `env`'s `PATH`, when {@link detectNodeVersion}
 * has answered for it or {@link rememberNodeVersion} was told; never spawns.
 * Only for Node itself: a version manager's shim (mise, asdf, Volta, a
 * wrapper script) picks the Node by the directory it runs in, so the version
 * it gave at the root may not be an app's.
 */
export function knownNodeVersion(env: NodeJS.ProcessEnv): string | undefined {
	const nodeBin = lookupOnPath("node", env);
	if (!nodeBin || !isNodeItself(nodeBin)) return undefined;
	return knownVersions.get(nodeBin);
}

const nodeItself = new Map<string, boolean>();

/** Whether the file at `path` starts with `#!`. */
function isScript(path: string): boolean {
	const head = Buffer.alloc(2);
	const fd = openSync(path, "r");
	try {
		readSync(fd, head, 0, 2, 0);
	} finally {
		closeSync(fd);
	}
	return head.toString("latin1") === "#!";
}

/** Whether `path` resolves to a `node` binary, not a script or another program's shim. */
function isNodeItself(path: string): boolean {
	let answer = nodeItself.get(path);
	if (answer === undefined) {
		try {
			const real = realpathSync(path);
			const name = basename(real);
			answer = (name === "node" || name === "node.exe") && !isScript(real);
		} catch {
			answer = false;
		}
		nodeItself.set(path, answer);
	}
	return answer;
}

async function readNodeVersion(
	nodeBin: string,
	env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
	try {
		const proc = Bun.spawn([nodeBin, "--version"], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			env,
			signal: AbortSignal.timeout(NODE_VERSION_TIMEOUT_MS),
			killSignal: "SIGKILL",
		});
		const [exitCode, stdout] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
		]);
		return exitCode === 0 ? parseNodeVersionOutput(stdout) : undefined;
	} catch {
		return undefined;
	}
}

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
	const numeric = NUMERIC_NODE_PIN.exec(text);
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
		// Even majors become LTS (in the October after their release, which an
		// install's directory cannot tell); the newest installed one is taken.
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
	// Without a HOME, only the managers' own variables say where to look:
	// a default joined onto "" would read the working directory.
	const home = env.HOME || undefined;
	const under = (...parts: string[]) =>
		home === undefined ? undefined : join(home, ...parts);
	const dataHome = env.XDG_DATA_HOME || under(".local", "share");
	const fnmRoots = env.FNM_DIR
		? [env.FNM_DIR]
		: [
				dataHome && join(dataHome, "fnm"),
				platform === "darwin"
					? under("Library", "Application Support", "fnm")
					: undefined,
				under(".fnm"),
			];
	const nvmRoot = env.NVM_DIR || under(".nvm");
	const voltaRoot = env.VOLTA_HOME || under(".volta");
	const miseRoot = env.MISE_DATA_DIR || (dataHome && join(dataHome, "mise"));
	const asdfRoot = env.ASDF_DATA_DIR || under(".asdf");

	const plain = (manager: NodeManager, dir: string) => ({
		manager,
		dir,
		binOf: (entry: string) => join(dir, entry, "bin"),
	});
	const roots = [
		nvmRoot && plain("nvm", join(nvmRoot, "versions", "node")),
		...fnmRoots.map((root) => {
			if (!root) return undefined;
			const dir = join(root, "node-versions");
			return {
				manager: "fnm" as const,
				dir,
				binOf: (entry: string) => join(dir, entry, "installation", "bin"),
			};
		}),
		voltaRoot && plain("volta", join(voltaRoot, "tools", "image", "node")),
		miseRoot && plain("mise", join(miseRoot, "installs", "node")),
		asdfRoot && plain("asdf", join(asdfRoot, "installs", "nodejs")),
	];
	return roots.filter((root) => root !== undefined && root !== "");
}

const FULL_VERSION = /^v?(\d+\.\d+\.\d+)$/;

/**
 * Every Node installed under a version manager, and the managers that have a
 * directory at all (for an install hint). One `readdir` per manager; an entry
 * that is not a full version (mise's `22` alias, `.downloads`) is skipped.
 */
export function listNodeInstalls(
	env: NodeLookupEnv,
	platform: NodeJS.Platform,
): { installs: NodeInstall[]; managers: NodeManager[] } {
	const roots = managerRoots(env, platform);
	// Doctor's checks each ask: one listing per run (the directories are the key).
	const key = `node-installs:${roots.map((root) => root.dir).join("\0")}`;
	return sharedRead(key, () => readNodeInstalls(roots));
}

function readNodeInstalls(roots: ReturnType<typeof managerRoots>): {
	installs: NodeInstall[];
	managers: NodeManager[];
} {
	const installs: NodeInstall[] = [];
	const managers: NodeManager[] = [];
	for (const { manager, dir, binOf } of roots) {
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
	const ltsWanted = ltsMajor === undefined ? undefined : String(ltsMajor);
	const wanted =
		request.kind === "version" ? request.parts.join(".") : ltsWanted;
	// What a manager calls the newest LTS or release, when the pin names no version.
	const lts = request.kind === "lts";
	const nvmAlias = lts ? "--lts" : "node";
	const fnmAlias = lts ? "--lts" : "--latest";
	const alias = lts ? "lts" : "latest";
	const asdfVersion = wanted ? `latest:${wanted}` : alias;
	return typedSwitch(manager, {
		nvm: () => `nvm install ${wanted ?? nvmAlias}`,
		fnm: () => `fnm install ${wanted ?? fnmAlias}`,
		volta: () => `volta install node@${wanted ?? alias}`,
		mise: () => `mise install node@${wanted ?? alias}`,
		asdf: () => `asdf install nodejs ${asdfVersion}`,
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
	platform: NodeJS.Platform,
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
export function describeNodeInstall(chosen: {
	pin: NodePin;
	install: NodeInstall;
}): string {
	const { pin, install } = chosen;
	return `Node ${install.version} (${install.manager}, ${pin.source} ${pin.spec})`;
}
