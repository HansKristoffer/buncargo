import { join } from "node:path";
import type { AnyDevConfig, MigrationConfig } from "../types";
import { resolvePrismaConfig } from "./config";
import { usesPrisma8 } from "./version";

/** What {@link prismaApplyCommand} picks the command from. */
export interface PrismaApply {
	prisma8: boolean;
	/** `"push"` applies the schema without its migrations, to a throwaway database. */
	schema: "migrate" | "push";
	/**
	 * The database is the checkout's own dev database. Prisma 8 records the
	 * contract it reaches in the checkout (`refs/db.json`), where the next
	 * plain `prisma migration plan` starts: a throwaway or deployed database
	 * must not move it.
	 */
	devDatabase: boolean;
}

/** The command that brings the Prisma database up to date, in `prisma.cwd`. */
export function prismaApplyCommand({
	prisma8,
	schema,
	devDatabase,
}: PrismaApply): string {
	const push = schema === "push";
	if (!prisma8) {
		return `bunx --no-install prisma ${push ? "db push" : "migrate deploy"}`;
	}

	const command = `bunx --no-install prisma ${push ? "db update" : "db migrate"}`;
	// A pushed contract may be ahead of the migrations: with the ref there, the
	// next plan would find nothing to migrate.
	return devDatabase && !push ? command : `${command} --no-advance-ref`;
}

/**
 * Every migration the config declares, in the order they run: Prisma's, by
 * the major installed in `root`, when `prisma` is configured, then
 * `migrations`. The Prisma one requires the Prisma database's service, so a
 * selection that leaves the database out leaves it out too.
 */
export function migrationsFor(
	config: Pick<AnyDevConfig, "prisma" | "migrations">,
	root: string,
	apply: Omit<PrismaApply, "prisma8">,
): MigrationConfig[] {
	const declared = [...(config.migrations ?? [])];
	if (!config.prisma) return declared;

	const { cwd, service } = resolvePrismaConfig(config.prisma);
	const prisma = {
		name: "prisma",
		command: prismaApplyCommand({
			...apply,
			prisma8: usesPrisma8(join(root, cwd)),
		}),
		cwd,
		requiredServices: [service],
	};
	return [prisma, ...declared];
}
