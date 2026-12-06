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
	// A standalone checkout without a package manifest: try pnpm-workspace.yaml.
	const workspaces = readPackageJson(root)?.workspaces;
	const declared = isRecord(workspaces) ? workspaces.packages : workspaces;
	if (Array.isArray(declared) && declared.every(isString)) return declared;
	const pnpmPackages = readPnpmWorkspacePackages(root);
	if (pnpmPackages) return pnpmPackages;
	return DEFAULT_PATTERNS;
}

/**
 * Every package directory `patterns` match, relative to `root`, with its
 * `package.json` (undefined when unreadable).
 */
export function workspaceManifests(
	root: string,
	patterns: readonly string[],
): { path: string; pkg: PackageJson | undefined }[] {
	const manifests = globPaths(
		patterns.map((pattern) => `${pattern.replace(/\/$/, "")}/package.json`),
		root,
	);
	return manifests.map((manifest) => {
		const path = manifest.replace(/\/package\.json$/, "");
		return { path, pkg: readPackageJson(join(root, path)) };
	});
}
