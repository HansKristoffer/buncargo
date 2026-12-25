import { execSync } from "node:child_process";
import { chownSync, existsSync, realpathSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getErrorMessage } from "hanzio";
import { canonicalCheckoutPath } from "./canonical-path";
import { CONFIG_FILENAMES, findMatchingUserConfig } from "./git-remote";
import { configPathOverride } from "./runtime-flags";
import { workspaceId } from "./workspace-identity";

/**
 * Where buncargo keeps state on disk: `~/.buncargo/` for the machine,
 * `<root>/.buncargo/` per checkout. The filenames stay with the module that
 * owns each file. The user-identity helpers are here because the root daemon
 * must still read and write the invoking user's `~/.buncargo`.
 */

export const STATE_DIRNAME = ".buncargo";

export interface InvokingUser {
	user: string;
	uid: number;
	gid: number;
	home: string;
}

export function invokingUserIdentity(
	env: NodeJS.ProcessEnv = process.env,
	ids: { uid?: number; gid?: number } = {},
): InvokingUser {
	const uid = ids.uid ?? process.getuid?.() ?? -1;
	const gid = ids.gid ?? process.getgid?.() ?? -1;
	const sudoUser = sudoUserWhenElevated(env, uid);
	if (sudoUser) {
		return {
			user: sudoUser,
			uid: Number.parseInt(env.SUDO_UID ?? "", 10) || uid,
			gid: Number.parseInt(env.SUDO_GID ?? "", 10) || gid,
			home: resolveUserHome(env, uid),
		};
	}
	return {
		user: env.USER?.trim() || env.LOGNAME?.trim() || "unknown",
		uid,
		gid,
		home: resolveUserHome(env, uid),
	};
}

/**
 * The user behind a `sudo` invocation, or `undefined` when not elevated.
 *
 * `resolveUserHome` and `invokingUserIdentity` must agree on this, or the
 * daemon gets root's home with the invoking user's uid.
 */
function sudoUserWhenElevated(
	env: NodeJS.ProcessEnv,
	uid: number | undefined,
): string | undefined {
	const sudoUser = env.SUDO_USER?.trim();
	if (!sudoUser) return undefined;
	return env.USER === "root" || uid === 0 ? sudoUser : undefined;
}

/** Homes that mean "root's own", not the invoking user's. */
const ROOT_HOMES = new Set(["/var/root", "/root"]);

const HOME_LOOKUP_TIMEOUT_MS = 2000;

/** Empty string records a lookup that already failed, so it is not retried. */
const homeLookupCache = new Map<string, string>();

function runHomeLookup(command: string): string | undefined {
	try {
		return execSync(command, {
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: HOME_LOOKUP_TIMEOUT_MS,
		}).trim();
	} catch {
		return undefined;
	}
}

/**
 * Ask the platform where a user's home is, at most once per user: every call
 * forks, and forking repeatedly out of a multithreaded runtime can deadlock
 * the child before it reaches `exec`.
 */
function lookupUserHome(user: string): string | undefined {
	const cached = homeLookupCache.get(user);
	if (cached !== undefined) return cached || undefined;

	const fromDirectoryService = runHomeLookup(
		`dscl . -read /Users/${user} NFSHomeDirectory`,
	)
		?.split(":")
		.pop()
		?.trim();
	const fromPasswd = fromDirectoryService
		? undefined
		: runHomeLookup(`getent passwd ${user}`)?.split(":")[5]?.trim();

	const home = fromDirectoryService || fromPasswd;
	homeLookupCache.set(user, home ?? "");
	return home;
}

export function resolveUserHome(
	env: NodeJS.ProcessEnv = process.env,
	uid: number | undefined = process.getuid?.(),
): string {
	const sudoUser = sudoUserWhenElevated(env, uid);
	const home = env.HOME?.trim();
	if (!sudoUser) return home || homedir();

	// The launchd/systemd service puts the invoking user's home in HOME, so the
	// daemon's reload loop never forks for a lookup.
	if (home && !ROOT_HOMES.has(home)) return home;

	return lookupUserHome(sudoUser) ?? home ?? homedir();
}

/**
 * `~/.buncargo`, machine-wide state shared by every checkout. Tests relocate
 * it through `HOME`: a dedicated override that outranks `HOME` leaks between
 * test files.
 */
export function getStateDir(home = resolveUserHome()): string {
	return join(home, STATE_DIRNAME);
}

/** A file directly inside {@link getStateDir}. */
export function stateFilePath(filename: string): string {
	return join(getStateDir(), filename);
}

/** `~/.buncargo/configs`, user-level external configs matched by Git remote. */
export function getUserConfigsDir(home = resolveUserHome()): string {
	return join(getStateDir(home), "configs");
}

/** `~/.buncargo/cache/node-compile`, shared Node 22+ V8 bytecode compile cache. */
export function getNodeCompileCacheDir(): string {
	return join(getStateDir(), "cache", "node-compile");
}

/** `~/.buncargo/external`, root for per-checkout state of external-config runs. */
export function getExternalStateRoot(home = resolveUserHome()): string {
	return join(getStateDir(home), "external");
}

/** `~/.buncargo/external/<checkout-hash>`, per-checkout state kept outside `root`. */
export function getExternalProjectStateDir(
	root: string,
	home = resolveUserHome(),
): string {
	return join(getExternalStateRoot(home), workspaceId(root));
}

/** Resolve `path` through its nearest existing ancestor so symlinked roots (macOS `/var` -> `/private/var`) match for not-yet-written files. */
function realpathThroughAncestor(path: string): string {
	const resolved = resolve(path);
	try {
		return realpathSync(resolved);
	} catch {
		const parent = dirname(resolved);
		if (parent === resolved) return resolved;
		return join(realpathThroughAncestor(parent), relative(parent, resolved));
	}
}

/** Whether `target` is `parent` or inside it, by spelling alone; a folder named `..x` is inside. */
export function isInside(parent: string, target: string): boolean {
	const rel = relative(parent, target);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** {@link isInside} after canonicalizing symlinks. */
export function isPathInside(parent: string, target: string): boolean {
	return isInside(
		realpathThroughAncestor(parent),
		realpathThroughAncestor(target),
	);
}

/** True when `path` lies inside `~/.buncargo/external`. */
export function isUnderExternalStateDir(
	path: string,
	home = resolveUserHome(),
): boolean {
	return isPathInside(getExternalStateRoot(home), path);
}

function hasInRepoConfig(root: string): boolean {
	return CONFIG_FILENAMES.some((file) => existsSync(join(root, file)));
}

/**
 * In-process external-config overrides set when `loadDevEnv` loads a config
 * with an explicit `configPath` (so library callers that never set
 * `BUNCARGO_CONFIG` still route project state outside `root`). Keyed by
 * `<home>\0<canonicalRoot>` so relocating `HOME` isolates every entry.
 */
const externalCheckoutOverrides = new Map<string, boolean>();

/** Record whether `root` is using an external config in this process. */
export function markExternalCheckout(root: string, external: boolean): void {
	const key = `${resolveUserHome()}\0${canonicalCheckoutPath(root)}`;
	externalCheckoutOverrides.set(key, external);
}

/** Clear in-process external-config registrations (called from `clearDevEnvCache`). */
export function clearExternalCheckouts(): void {
	externalCheckoutOverrides.clear();
}

/**
 * Whether per-checkout state for `root` belongs in `~/.buncargo/external/<hash>/`
 * instead of `<root>/.buncargo/`.
 */
export function usesExternalProjectState(
	root: string,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const home = resolveUserHome(env);
	const canonicalRoot = canonicalCheckoutPath(root);

	const recorded = externalCheckoutOverrides.get(`${home}\0${canonicalRoot}`);
	if (recorded !== undefined) return recorded;

	const envConfig = configPathOverride(env);
	if (envConfig !== undefined) {
		// Unrelated checkouts that `ls`, `doctor`, `links` or `gc` inspect keep
		// their own in-repo state.
		const inActiveCheckout = isPathInside(canonicalRoot, process.cwd());
		const hasLocalRepoState =
			hasInRepoConfig(canonicalRoot) ||
			existsSync(join(canonicalRoot, STATE_DIRNAME));
		if (inActiveCheckout || !hasLocalRepoState) {
			const resolvedConfig = resolve(envConfig);
			return !isPathInside(canonicalRoot, resolvedConfig);
		}
	}

	if (hasInRepoConfig(canonicalRoot)) return false;

	// So `stop`, `logs`, `gc` and the watchdog find the state without `--config`.
	const externalDir = getExternalProjectStateDir(canonicalRoot, home);
	if (
		existsSync(externalDir) &&
		!existsSync(join(canonicalRoot, STATE_DIRNAME))
	) {
		return true;
	}

	return (
		findMatchingUserConfig(canonicalRoot, getUserConfigsDir(home)) !== undefined
	);
}

/** The checkout's state directory, wherever {@link usesExternalProjectState} puts it. */
export function getProjectStateDir(root: string): string {
	return usesExternalProjectState(root)
		? getExternalProjectStateDir(root)
		: join(root, STATE_DIRNAME);
}

/** A file directly inside {@link getProjectStateDir}. */
export function projectStateFilePath(root: string, filename: string): string {
	return join(getProjectStateDir(root), filename);
}

/**
 * A path inside `<root>/.buncargo`, relative to the root: what a message or a
 * config default shows.
 */
export function projectStateRelPath(...segments: string[]): string {
	return join(STATE_DIRNAME, ...segments);
}

/** Causes already reported, so a per-second daemon write logs once. */
const reportedChownFailures = new Set<string>();

/**
 * Hand a root-written file back to the invoking user, with `chownSync` because
 * the daemon must not fork after every write ({@link lookupUserHome}). A
 * failure is logged: the user's next `buncargo dev` would hit a bare `EACCES`.
 */
export function chownToInvokingUser(path: string): void {
	const { env } = process;
	const uid = Number.parseInt(env.SUDO_UID ?? "", 10);
	if (!Number.isInteger(uid) || process.getuid?.() !== 0) return;

	const gid = Number.parseInt(env.SUDO_GID ?? "", 10);
	try {
		chownSync(path, uid, Number.isInteger(gid) ? gid : uid);
	} catch (error) {
		const message = getErrorMessage(error);
		const key = `${path}:${message}`;
		if (reportedChownFailures.has(key)) return;
		reportedChownFailures.add(key);

		try {
			writeSync(
				2,
				`[buncargo hosts] ${path} is still owned by root: ${message}\n`,
			);
		} catch {
			// stderr is gone; the EACCES on the next user write is all that is left
		}
	}
}
