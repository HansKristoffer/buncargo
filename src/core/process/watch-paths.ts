import { existsSync } from "node:fs";
import { relative, resolve } from "node:path";

/**
 * One owner's `watch.paths` and the directory they are relative to, which
 * differs by owner: an app's `cwd`, a task's `cwd` (else its app's), a
 * `functionsBuild`'s `cwd`, each defaulting to the root. `base` says which,
 * for the message.
 */
export interface WatchPathsOwner {
	/** Where the paths are written: `tasks.routes.watch.paths`. */
	readonly field: string;
	readonly paths: readonly string[];
	/** The directory they resolve from, relative to the root (`""` or `.` for the root). */
	readonly cwd: string | undefined;
	/** That directory in words: "the task's cwd", "app admin's cwd". */
	readonly base: string;
}

/**
 * A line for each watched path that names nothing: the path as written, where
 * it resolved and the base it resolved from. A watcher on a missing path only
 * warns once at start, and its changes are never seen.
 */
export function missingWatchPaths(
	root: string,
	owners: readonly WatchPathsOwner[],
): string[] {
	return owners.flatMap((owner) => {
		const dir = resolve(root, owner.cwd ?? ".");
		const atRoot = relative(root, dir) === "";
		const from = atRoot ? "the root" : `${owner.base} ${relative(root, dir)}`;
		return owner.paths
			.filter((path) => !existsSync(resolve(dir, path)))
			.map(
				(path) =>
					`${owner.field} "${path}": ${relative(root, resolve(dir, path)) || "."} does not exist (relative to ${from})`,
			);
	});
}
