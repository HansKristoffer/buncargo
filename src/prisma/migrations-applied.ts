import { resolve } from "node:path";
import { interpolateCliName } from "../core/runtime-flags";
import { plural } from "../core/style";
import type { PrismaConfig, ResolvedService } from "../types";
import { resolvePrismaConfig } from "./config";
import { LOOPBACK_HOSTNAMES } from "./foreign-urls";
import { appliedButMissing, listMigrationFolders } from "./migration-chain";
import { queryPostgres } from "./postgres-query";

export interface MigrationRow {
	migration_name: string;
	finished_at: unknown | null;
	rolled_back_at: unknown | null;
}

/** Read all rows so failed/rolled-back attempts cannot be hidden by an applied row. */
export async function readMigrationRows(
	url: string,
	signal?: AbortSignal,
): Promise<MigrationRow[]> {
	return queryPostgres<MigrationRow>(
		url,
		"SELECT migration_name, finished_at, rolled_back_at FROM _prisma_migrations",
		2000,
		signal,
	);
}

/** Undefined means deploy must decide. This is a shortcut, never a migration validator. */
export async function appliedMigrationCount(
	input: {
		root: string;
		prisma: Pick<PrismaConfig, "cwd" | "migrations">;
		service: ResolvedService;
		url?: string;
		signal?: AbortSignal;
	},
	readRows: typeof readMigrationRows,
): Promise<number | undefined> {
	input.signal?.throwIfAborted();
	if (input.service.preset !== "postgres" || !input.url) return;

	try {
		const url = new URL(input.url);
		const isLocalPostgres =
			LOOPBACK_HOSTNAMES.has(url.hostname) &&
			["postgres:", "postgresql:"].includes(url.protocol);
		if (!isLocalPostgres) return;

		const { cwd, migrations } = resolvePrismaConfig(input.prisma);
		const local = await listMigrationFolders(
			resolve(input.root, cwd, migrations),
		);
		if (local.length === 0) return;

		const rows = await readRows(input.url, input.signal);
		const hasUnfinishedRow = rows.some(
			(row) => row.finished_at == null || row.rolled_back_at != null,
		);
		if (hasUnfinishedRow) return;

		const applied = new Set(rows.map((row) => row.migration_name));
		return local.every((name) => applied.has(name)) ? local.length : undefined;
	} catch {
		// An abort is the caller's, not "cannot say".
		input.signal?.throwIfAborted();
		return undefined;
	}
}

/**
 * The migrations the database at `url` finished that `dir` no longer has,
 * as when a branch squashed the chain. Undefined when the database cannot
 * say (unreachable, no `_prisma_migrations`): Prisma then decides.
 */
export async function missingAppliedMigrations(
	url: string,
	dir: string,
	readRows: typeof readMigrationRows,
): Promise<string[] | undefined> {
	try {
		const [rows, local] = await Promise.all([
			readRows(url),
			listMigrationFolders(dir),
		]);
		return appliedButMissing(rows, local);
	} catch {
		return undefined;
	}
}

/** What is wrong with a database {@link missingAppliedMigrations} found, then the way past it. */
export function squashedChainLines(
	database: string,
	missing: readonly string[],
): string[] {
	const count = plural(missing.length, "migration");
	return [
		`${database} applied ${count} this checkout no longer has (${missing.join(", ")}): the chain was squashed or rewritten.`,
		interpolateCliName(
			"Only recreating the database gets past it, and that drops its data: bunx buncargo dev --reset --yes. Ask before running it.",
		),
	];
}
