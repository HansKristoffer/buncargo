import { join } from "node:path";
import { isRecord, isString } from "hanzio";
import {
	type PackageJson,
	readPackageJson,
	readPnpmWorkspacePackages,
} from "../core/package-manager";
import { globPaths } from "./glob";

const DEFAULT_PATTERNS = ["apps/*", "packages/*", "modules"];

/**
 * Explicit patterns win; otherwise honor `package.json` `workspaces`, then
 * `pnpm-workspace.yaml` `packages`, before falling back to defaults.
 */
export function workspacePatterns(root: string, override?: string[]): string[] {
	if (override !== undefined) return override;
	const workspaces = readPackageJson(root)?.workspaces;
	const declared = isRecord(workspaces) ? workspaces.packages : workspaces;
	if (Array.isArray(declared) && declared.every(isString)) return declared;
	const pnpmPackages = readPnpmWorkspacePackages(root);
	if (pnpmPackages) return pnpmPackages;
	return DEFAULT_PATTERNS;
}

/** A package directory, relative to the root. */
export interface WorkspaceManifest {
	path: string;
	/** Undefined when its `package.json` is unreadable. */
	pkg: PackageJson | undefined;
}

/**
 * Every package directory `patterns` match, each once, with its
 * `package.json`.
 */
export function workspaceManifests(
	root: string,
	patterns: readonly string[],
): WorkspaceManifest[] {
	const manifests = globPaths(
		patterns.map((pattern) => `${pattern.replace(/\/$/, "")}/package.json`),
		root,
	);
	return manifests.map((manifest) => {
		const path = manifest.replace(/\/package\.json$/, "");
		return { path, pkg: readPackageJson(join(root, path)) };
	});
}
