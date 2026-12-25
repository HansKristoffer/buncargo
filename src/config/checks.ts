import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { findMonorepoRoot } from "../core/ports";

/** For `setupChecks`: whether a path exists, relative to the monorepo root (not the working directory). */
export function exists(path: string): boolean {
	return existsSync(
		isAbsolute(path) ? path : resolve(findMonorepoRoot(), path),
	);
}
