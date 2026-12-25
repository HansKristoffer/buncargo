import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * Git metadata read from disk, without forking git.
 *
 * Kept as a tiny filesystem-only leaf so `buncargo` config helpers
 * (`lookupRunningApp`) and `run-publish.ts` can read it without pulling in
 * process supervision or runtime modules.
 */

/**
 * The git directory for `root`, found the way git finds it: the nearest `.git`
 * above it, or the directory a worktree's `.git` file points at. Undefined
 * outside a repository or for a `.git` file it cannot read.
 */
function findGitDir(root: string): string | undefined {
	try {
		for (let dir = resolve(root); ; dir = dirname(dir)) {
			const dotGit = join(dir, ".git");
			if (existsSync(dotGit)) {
				if (!statSync(dotGit).isFile()) return dotGit;
				const text = readFileSync(dotGit, "utf-8");
				const match = /^gitdir:\s*(.+?)\s*$/m.exec(text);
				return match?.[1] ? resolve(dir, match[1]) : undefined;
			}
			if (dirname(dir) === dir) return undefined;
		}
	} catch {
		return undefined;
	}
}

/**
 * The repository's git directory and common directory: a worktree's own git
 * directory names the main one in `commondir`.
 */
export function findGitDirs(
	root: string,
): { gitDir: string; commonDir: string } | undefined {
	const gitDir = findGitDir(root);
	if (gitDir === undefined) return undefined;
	try {
		const common = readFileSync(join(gitDir, "commondir"), "utf-8").trim();
		if (common) return { gitDir, commonDir: resolve(gitDir, common) };
	} catch {
		// Not a worktree: its git directory is the common one.
	}
	return { gitDir, commonDir: gitDir };
}

/**
 * The current Git branch of a checkout, or `undefined` on detached HEAD,
 * non-git directories, or unreadable metadata.
 */
export function readGitBranch(root: string): string | undefined {
	const gitDir = findGitDir(root);
	if (!gitDir) return undefined;
	try {
		const head = readFileSync(join(gitDir, "HEAD"), "utf-8").trim();
		const match = head.match(/^ref:\s*refs\/heads\/(.+)$/);
		return match?.[1];
	} catch {
		return undefined;
	}
}
