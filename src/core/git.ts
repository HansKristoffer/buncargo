import { lstatSync } from "node:fs";
import { join, posix } from "node:path";
import { runSync } from "./process/exec";

// check-ignore can successfully answer "none" with exit 1.
const GIT_UNAVAILABLE = 127;

/**
 * Run `git` in `root` and read stdout: the one way buncargo asks git
 * something. `ok` is false when git is missing, `root` is not a repository, or
 * the command failed. buncargo only reads, so it never takes git's optional
 * locks: a pre-commit hook runs `buncargo check` while git holds the index.
 */
export function git(
	root: string,
	args: readonly string[],
	options: { input?: string; maxBufferBytes?: number } = {},
): { ok: boolean; exitCode: number; stdout: string; stderr: string } {
	const result = runSync(["git", "--no-optional-locks", ...args], {
		cwd: root,
		spawnFailureExitCode: GIT_UNAVAILABLE,
		...options,
	});
	return {
		ok: result.exitCode === 0,
		exitCode: result.exitCode,
		stdout: result.stdout,
		stderr: result.stderr,
	};
}

function ignoreReply(result: ReturnType<typeof git>, separator: string) {
	if (result.ok) return new Set(result.stdout.split(separator).filter(Boolean));
	// A negative answer may still have tracing or warnings on stderr.
	if (result.exitCode === 1 && !result.stdout) return new Set<string>();
	return undefined;
}

/** Git echoes ignored paths verbatim. A failed query answers nothing. */
export function gitIgnoreBatch(
	root: string,
	paths: readonly string[],
): ReadonlySet<string> | undefined {
	if (paths.length === 0) return new Set();
	const result = git(root, ["check-ignore", "--stdin", "-z"], {
		input: `${paths.join("\0")}\0`,
	});
	return ignoreReply(result, "\0");
}

/**
 * With --stdin Git scans the entire index once per path. With arguments
 * it checks the group in one pass, but quotes unusual names on output.
 * Bound both the argument count and bytes, and keep stdin for everything
 * Git might quote. A large inherited environment can still exhaust ARG_MAX.
 */
function checkGeneratedPaths(root: string, paths: readonly string[]) {
	const useArguments =
		paths.length >= 64 &&
		paths.length <= 1_024 &&
		paths.every((path) => /^[a-zA-Z0-9._@ /-]+$/.test(path)) &&
		paths.join("\0").length < 16 * 1024;
	if (!useArguments) return gitIgnoreBatch(root, paths);

	const result = git(root, ["check-ignore", "--", ...paths]);
	if (result.exitCode === GIT_UNAVAILABLE) return gitIgnoreBatch(root, paths);
	return ignoreReply(result, "\n");
}

/**
 * A path beyond a symlink can make Git reject the entire batch. Inspect
 * parents only after a failure, stopping at the first missing directory or
 * link. The result only groups retries. Git still decides every path.
 */
function pathsToCheckAlone(root: string, paths: readonly string[]) {
	const links = new Map<string, boolean | undefined>();
	const separate = (path: string) => {
		// Git can resolve ".." even through a missing directory. Leave those
		// paths to Git without probing outside the checkout.
		const parts = path.split("/");
		if (parts.includes("..")) return true;

		let dir = root;
		for (const part of parts.slice(0, -1)) {
			dir = join(dir, part);
			if (!links.has(dir)) {
				try {
					const stat = lstatSync(dir, { throwIfNoEntry: false });
					links.set(dir, stat?.isSymbolicLink());
				} catch {
					return true;
				}
			}
			const link = links.get(dir);
			if (link === undefined) return false;
			if (link) return true;
		}
		return false;
	};
	return new Set(paths.filter(separate));
}

// Git also rejects paths inside submodules, even before they are checked
// out. Only consult the index if separating symlinks didn't suffice.
function pathsInSubmodules(root: string, paths: readonly string[]) {
	const result = git(root, ["ls-files", "--stage", "-z"]);
	if (!result.ok) return undefined;
	const modules = new Set<string>();
	for (const entry of result.stdout.split("\0")) {
		if (entry.startsWith("160000 ")) {
			modules.add(entry.slice(entry.indexOf("\t") + 1));
		}
	}
	if (!modules.size) return [];
	return paths.filter((written) => {
		// Compare Git's spelling for ./ and repeated slashes. The actual
		// check still uses the original path, including any trailing slash.
		const path = posix.normalize(written);
		let slash = path.indexOf("/");
		while (slash !== -1) {
			if (modules.has(path.slice(0, slash))) return true;
			slash = path.indexOf("/", slash + 1);
		}
		return false;
	});
}

/**
 * Which generated paths Git ignores. If one path spoils the batch, still
 * check the others. Checkout file sync needs a definite answer for the
 * entire batch and calls gitIgnoreBatch directly.
 */
export function gitIgnoredPaths(
	root: string,
	paths: readonly string[],
): ReadonlySet<string> {
	const ignored = checkGeneratedPaths(root, paths);
	if (ignored) return ignored;

	const separate = pathsToCheckAlone(root, paths);
	const remaining = paths.filter((path) => !separate.has(path));
	let rest =
		separate.size && remaining.length
			? checkGeneratedPaths(root, remaining)
			: undefined;
	if (!rest && paths.length > 1) {
		const nested =
			remaining.length > 1 ? pathsInSubmodules(root, remaining) : undefined;
		if (!nested) {
			// When nothing can be grouped or the index couldn't be read,
			// check that Git can process even empty input before retrying.
			const probe = git(root, ["check-ignore", "--stdin", "-z"]);
			if (probe.exitCode === 128 || probe.exitCode === GIT_UNAVAILABLE)
				return new Set();
		} else if (nested.length) {
			for (const path of nested) separate.add(path);
			rest = checkGeneratedPaths(
				root,
				remaining.filter((path) => !separate.has(path)),
			);
		}
	}
	const recovered = new Set(rest);
	// Keep using stdin, even for one path. A leading dash is part of the name.
	for (const path of rest ? separate : new Set(paths)) {
		if (gitIgnoreBatch(root, [path])?.has(path)) recovered.add(path);
	}
	return recovered;
}

/**
 * The branch a change is compared with when none is named: the remote's
 * default branch, else `origin/main`, else `main`; undefined with none.
 */
export function defaultBaseRef(root: string): string | undefined {
	const remoteHead = git(root, ["rev-parse", "--abbrev-ref", "origin/HEAD"]);
	const named = remoteHead.stdout.trim();
	if (remoteHead.ok && named !== "" && named !== "origin/HEAD") return named;

	return ["origin/main", "main"].find(
		(ref) =>
			git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).ok,
	);
}
