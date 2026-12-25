import { isRecord } from "hanzio";
import { git } from "../core/git";
import { CONFIG_FILENAMES } from "../core/git-remote";
import type { WorkspaceManifest } from "./workspaces";

/**
 * `typecheck --changed`: which workspaces a change can break.
 *
 * A changed file selects the workspace that contains it, and every workspace
 * that depends on that one through its package.json, transitively: a change
 * to a shared package can break an app that only imports it. A change to a
 * {@link isRootWideFile} selects everything, the root config check included.
 */

export interface WorkspaceNode {
	path: string;
	name?: string;
	dependencies: string[];
}

export type ChangedSelection =
	{ kind: "all" } | { kind: "workspaces"; paths: string[] };

const ROOT_WIDE_FILE =
	/^(package\.json|bun\.lockb?|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig[^/]*\.json)$/;

/** A root file that shapes every program: a manifest, lockfile, root tsconfig or the dev config. */
export function isRootWideFile(file: string): boolean {
	return ROOT_WIDE_FILE.test(file) || CONFIG_FILENAMES.includes(file);
}

function containingPath(file: string, paths: ReadonlySet<string>) {
	// Try the nearest directory first. An included root is the fallback,
	// even when a workspace name is as short as ".".
	for (
		let end = file.lastIndexOf("/");
		end > 0;
		end = file.lastIndexOf("/", end - 1)
	) {
		const directory = file.slice(0, end);
		if (paths.has(directory)) return directory;
	}
	return paths.has(".") ? "." : undefined;
}

export function selectChangedWorkspaces(
	changedFiles: readonly string[],
	graph: readonly WorkspaceNode[],
	checkablePaths: readonly string[],
): ChangedSelection {
	// Only bare filenames are root-wide, even when typecheck.include has ".".
	if (changedFiles.some(isRootWideFile)) return { kind: "all" };

	const pathByName = new Map(
		graph.flatMap((node) => (node.name ? [[node.name, node.path]] : [])),
	);
	const dependents = new Map<string, string[]>();
	for (const node of graph) {
		for (const dependency of node.dependencies) {
			const target = pathByName.get(dependency);
			if (!target) continue;
			dependents.set(target, [...(dependents.get(target) ?? []), node.path]);
		}
	}

	const affected = new Set<string>();
	const visit = (path: string) => {
		if (affected.has(path)) return;
		affected.add(path);
		for (const dependent of dependents.get(path) ?? []) visit(dependent);
	};

	const paths = new Set([...graph.map((node) => node.path), ...checkablePaths]);
	for (const file of changedFiles) {
		const path = containingPath(file, paths);
		if (path) visit(path);
	}

	return {
		kind: "workspaces",
		paths: checkablePaths.filter((path) => affected.has(path)),
	};
}

const keysOf = (value: unknown) => (isRecord(value) ? Object.keys(value) : []);

/** Every package in the workspace patterns, typecheck script or not. */
export function workspaceGraph(
	manifests: readonly WorkspaceManifest[],
): WorkspaceNode[] {
	// An unreadable manifest has no edges to follow.
	return manifests.flatMap(({ path, pkg }) =>
		pkg
			? [
					{
						path,
						name: typeof pkg.name === "string" ? pkg.name : undefined,
						dependencies: [
							...new Set([
								...keysOf(pkg.dependencies),
								...keysOf(pkg.devDependencies),
								...keysOf(pkg.peerDependencies),
							]),
						],
					},
				]
			: [],
	);
}

/**
 * The paths a git listing prints, or undefined when it failed, which is not an
 * empty list. NUL-separated: in lines, git quotes a name with an `å` in it.
 */
export function gitPaths(
	root: string,
	command: "diff" | "ls-files",
	args: readonly string[],
): string[] | undefined {
	const result = git(root, [command, "-z", ...args]);
	return result.ok ? result.stdout.split("\0").filter(Boolean) : undefined;
}

/** The merge base of HEAD and the first of `refs` that has one. */
function mergeBase(root: string, refs: readonly string[]): string | undefined {
	for (const ref of refs) {
		const result = git(root, ["merge-base", "HEAD", ref]);
		if (result.ok) return result.stdout.trim();
	}
	return undefined;
}

/**
 * Files changed since the merge base with `ref` (default: the remote's default
 * branch), committed or not, plus untracked files. Deleted files count: a
 * removed export breaks its importers. Paths are relative to `root`.
 */
export function changedFilesSince(root: string, ref?: string): string[] {
	// Not defaultBaseRef: that picks the first ref that exists, and a shallow
	// clone's origin/HEAD can exist without sharing a merge base with HEAD.
	const base = mergeBase(
		root,
		ref ? [ref] : ["origin/HEAD", "origin/main", "main"],
	);
	if (!base) {
		throw new Error(
			ref
				? `--changed: no merge base between HEAD and "${ref}".`
				: "--changed: no origin/HEAD, origin/main or main to compare against. Pass --changed=<ref>.",
		);
	}

	// --no-renames: a rename lists only its new path, and the workspace the
	// file left can break too.
	const tracked = gitPaths(root, "diff", [
		"--name-only",
		"--relative",
		"--no-renames",
		base,
	]);
	const untracked = gitPaths(root, "ls-files", [
		"--others",
		"--exclude-standard",
	]);
	if (!tracked || !untracked) {
		throw new Error("--changed: git could not list the changed files.");
	}
	return [...new Set([...tracked, ...untracked])];
}
