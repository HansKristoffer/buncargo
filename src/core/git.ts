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
