import { dirname, join } from "node:path";
import { readPackageJson } from "../core/package-manager";

/**
 * The major version of the `prisma` package installed for `dir`, if any: the
 * nearest `node_modules` above it that has one. Read from disk each time,
 * since the module resolver remembers where a symlinked package was and would
 * miss an upgrade under a live environment.
 */
export function installedPrismaMajor(dir: string): number | undefined {
	const installed = readPackageJson(join(dir, "node_modules", "prisma"));
	if (installed) {
		const major = Number.parseInt(String(installed.version), 10);
		return Number.isFinite(major) ? major : undefined;
	}

	const parent = dirname(dir);
	return parent === dir ? undefined : installedPrismaMajor(parent);
}

/**
 * Whether the Prisma CLI installed for `dir` is 8 or later, which replaced
 * `migrate deploy`, `db push`, `migrate diff` and `generate`. Without an
 * installed Prisma, no: `bunx --no-install` then fails by itself.
 */
export function usesPrisma8(dir: string): boolean {
	return (installedPrismaMajor(dir) ?? 7) >= 8;
}
