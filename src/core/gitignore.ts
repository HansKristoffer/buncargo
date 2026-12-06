import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sharedRead } from "./read-scope";

/**
 * Reading and extending a checkout's `.gitignore`: what `doctor` and `setup`
 * check and fix for the files buncargo and its integrations write.
 */

function trimSlashes(path: string): string {
	return path.replace(/^\/+|\/+$/g, "");
}

/** Whether `.gitignore` names a path, the way a person would write it. */
export function gitignoreCovers(root: string, path: string): boolean {
	try {
		const bare = trimSlashes(path);
		return readFileSync(join(root, ".gitignore"), "utf8")
			.split("\n")
			.map((line) => trimSlashes(line.trim()))
			.some((line) => line === bare || line === `${bare}/**`);
	} catch {
		return false;
	}
}

/**
 * Whether git ignores a path; outside a git checkout nothing is. Asks git
 * rather than reading `.gitignore`: patterns, nested ignore files and
 * negations all count, and only git knows them. A `directory` is asked about
 * with a trailing slash: git matches a `name/` pattern against a folder that
 * does not exist yet only then.
 */
export function isGitIgnored(
	root: string,
	path: string,
	options: { directory?: boolean } = {},
): boolean {
	const asked = options.directory && !path.endsWith("/") ? `${path}/` : path;
	// Once per doctor run: each profile that changes an integration asks again.
	return sharedRead(`git-check-ignore:${root}\0${asked}`, () => {
		// Not `git()`: its exec import would join every config load's graph.
		const result = Bun.spawnSync(["git", "check-ignore", "-q", asked], {
			cwd: root,
			stdout: "ignore",
			stderr: "ignore",
		});
		return result.exitCode === 0;
	});
}

/** Append lines to `.gitignore`, creating it when missing. */
export function appendToGitignore(
	root: string,
	lines: readonly string[],
): void {
	const path = join(root, ".gitignore");

	const current = existsSync(path) ? readFileSync(path, "utf8") : "";
	const prefix = current && !current.endsWith("\n") ? "\n" : "";
	writeFileSync(path, `${current}${prefix}${lines.join("\n")}\n`);
}
