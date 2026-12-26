import { realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/**
 * Canonical absolute path for comparing checkout roots across symlinks
 * (e.g. macOS `/var` vs `/private/var`). Falls back to `resolve(base, path)`
 * when the path does not exist on disk.
 */
export function canonicalCheckoutPath(
	path: string,
	base: string = process.cwd(),
): string {
	const resolved = resolve(base, path);
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

/** Resolve `path` through its nearest existing ancestor so symlinked roots (macOS `/var` -> `/private/var`) match for not-yet-written files. */
export function realpathThroughAncestor(path: string): string {
	const resolved = resolve(path);
	try {
		return realpathSync(resolved);
	} catch {
		const parent = dirname(resolved);
		if (parent === resolved) return resolved;
		return join(realpathThroughAncestor(parent), relative(parent, resolved));
	}
}

/** Whether two roots name one checkout, through symlinks. */
export function sameCheckoutPath(a: string, b: string): boolean {
	return a === b || canonicalCheckoutPath(a) === canonicalCheckoutPath(b);
}
