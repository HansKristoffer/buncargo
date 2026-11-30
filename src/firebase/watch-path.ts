import {
	lstatSync,
	mkdirSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/**
 * The Functions emulator reloads the function list when a file under
 * `functions.source` changes, through chokidar with this rule among its
 * `ignored` (13.x `connect()`, 15.x `createIgnoredFilter`). chokidar 3 and 4
 * test it against the absolute path, so in a checkout under a hidden folder
 * (`~/.t3/worktrees/…`, `.claude/worktrees/…`) every change is ignored: a
 * rebuild lands on disk and the emulator keeps the old functions.
 */
export const FIREBASE_WATCH_IGNORE = /(^|[/\\])\../;

/** Whether firebase-tools' watcher ignores everything under `path`. */
export function isIgnoredByFirebaseWatch(path: string): boolean {
	return FIREBASE_WATCH_IGNORE.test(path);
}

/**
 * How the CLI gets a project directory its watcher sees. `direct`: the path
 * has no hidden folder. `link`: start it with `--config` through `link`, a
 * symlink standing in for `projectDir` (firebase-tools takes the project
 * directory from that path without resolving it, and `Config.path()`
 * refuses a source outside it, so the link replaces the project directory,
 * not the source folder). `unfixable`: no link helps; `reason` says why.
 */
export type FunctionsWatchPlan =
	| { kind: "direct" }
	| { kind: "link"; link: string; projectDir: string }
	| { kind: "unfixable"; reason: string };

/** The folder name of the link inside its directory. */
const LINK_NAME = "project";

/**
 * Plan for `functions.source` (`sources`, relative to `projectDir`).
 * `linkDirs` are where the link may go, preferred first (the suite's temp
 * dir, then `/tmp`); one is usable when neither its path nor what it
 * resolves to has a hidden folder (macOS reports `/var/folders/…` as
 * `/private/var/folders/…`).
 */
export function planFunctionsWatch(input: {
	projectDir: string;
	sources: readonly string[];
	linkDirs: readonly string[];
	realpath: (path: string) => string;
}): FunctionsWatchPlan {
	const { projectDir } = input;
	// One outside the project firebase-tools refuses on its own.
	const hiddenSource = input.sources.find((source) => {
		const inside = relative(projectDir, resolve(projectDir, source));
		return !inside.startsWith("..") && isIgnoredByFirebaseWatch(inside);
	});
	if (hiddenSource !== undefined) {
		return {
			kind: "unfixable",
			reason: `functions.source "${hiddenSource}" has a folder starting with a dot inside the project`,
		};
	}
	const hidden = input.sources.some((source) =>
		isIgnoredByFirebaseWatch(resolve(projectDir, source)),
	);
	if (!hidden) return { kind: "direct" };

	const { realpath } = input;
	const dir = input.linkDirs.find(
		(candidate) =>
			!isIgnoredByFirebaseWatch(candidate) &&
			!isIgnoredByFirebaseWatch(realpath(candidate)),
	);
	if (input.linkDirs.length === 0) {
		return {
			kind: "unfixable",
			reason: "buncargo links the project directory only on macOS and Linux",
		};
	}
	if (dir === undefined) {
		return {
			kind: "unfixable",
			reason: `every place for a link to the project has a folder starting with a dot (${input.linkDirs.join(", ")})`,
		};
	}
	return { kind: "link", link: join(dir, LINK_NAME), projectDir };
}

/** `path` resolved, through its nearest existing ancestor when it is not there yet. */
export function realpathOfExisting(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		const parent = dirname(path);
		if (parent === path) return path;
		return join(realpathOfExisting(parent), relative(parent, path));
	}
}

/** Make `link` point at `target`, keeping one that already does. Throws when it cannot. */
export function ensureProjectLink(link: string, target: string): void {
	try {
		if (lstatSync(link).isSymbolicLink() && readlinkSync(link) === target) {
			return;
		}
		rmSync(link, { recursive: true, force: true });
	} catch {
		// Not there yet.
	}
	mkdirSync(dirname(link), { recursive: true });
	symlinkSync(target, link, "dir");
}
