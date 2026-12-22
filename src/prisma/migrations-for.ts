import type { AnyDevConfig, MigrationConfig } from "../types";
import { resolvePrismaConfig } from "./config";

/** The command that applies the Prisma migrations, in `prisma.cwd`. */
export const PRISMA_MIGRATE_DEPLOY = "bunx --no-install prisma migrate deploy";

/**
 * Every migration the config declares, in the order they run: `prisma
 * migrate deploy` when `prisma` is configured, then `migrations`. The Prisma
 * one requires the Prisma database's service, so a selection that leaves the
 * database out leaves it out too.
 */
export function migrationsFor(
	config: Pick<AnyDevConfig, "prisma" | "migrations">,
): MigrationConfig[] {
	const declared = [...(config.migrations ?? [])];
	if (!config.prisma) return declared;

	const { cwd, service } = resolvePrismaConfig(config.prisma);
	const deploy = {
		name: "prisma",
		command: PRISMA_MIGRATE_DEPLOY,
		cwd,
		requiredServices: [service],
	};
	return [deploy, ...declared];
}
