import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { globPaths } from "./glob";
import { workspacePatterns } from "./workspaces";

const TSC = join("node_modules", "typescript", "bin", "tsc");

/**
 * Prefer the project's own `tsc`, from the root or else a workspace: `bunx tsc`
 * with no local TypeScript downloads the latest from npm, which can reject a
 * valid `dev.config.ts` (it rejects `process` unless `types` names `node`).
 * Monorepos often install TypeScript only inside workspaces.
 */
export function resolveProjectTsc(root: string): string {
	for (let dir = root; ; dir = dirname(dir)) {
		const tsc = join(dir, TSC);
		if (existsSync(tsc)) return tsc;
		if (dirname(dir) === dir) break;
	}

	// The first workspace, in path order, with a TypeScript of its own.
	for (const workspace of globPaths(workspacePatterns(root), root, {
		directories: true,
	})) {
		const tsc = join(root, workspace, TSC);
		if (existsSync(tsc)) return tsc;
	}

	throw new Error(
		"No project TypeScript compiler found. Install typescript in the root or a declared workspace.",
	);
}
