import { runSync } from "./process/exec";

/**
 * Run `git` in `root` and read stdout: the one way buncargo asks git
 * something. `ok` is false when git is missing, `root` is not a repository, or
 * the command failed.
 */
export function git(
	root: string,
	args: readonly string[],
	options: { input?: string; maxBufferBytes?: number } = {},
): { ok: boolean; stdout: string; stderr: string } {
	const result = runSync(["git", ...args], { cwd: root, ...options });
	return {
		ok: result.exitCode === 0,
		stdout: result.stdout,
		stderr: result.stderr,
	};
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
