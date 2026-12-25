import { Database } from "bun:sqlite";
import { expect, it, spyOn } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveService } from "../config/resolve";
import { useTempDirs } from "../core/test-env.testing";
import { createDevEnvironment } from "../environment/create-dev-environment";
import type { ServiceConfig } from "../types";
import { PRISMA_SQUASHED_CHAIN_EXIT } from "./migration-chain";
import {
	createPrismaRunner,
	databaseHealthCheck,
	destructivePrismaAction,
} from "./prisma";
import { installedPrismaMajor } from "./version";

const tempDir = useTempDirs();

// migrate-check picks its `migrate diff` flags by this: Prisma 7 renamed and
// removed the ones 6 needs.
function project(): string {
	const dir = tempDir("buncargo-prisma-");
	writeFileSync(join(dir, "package.json"), "{}");
	return dir;
}

it("reads the installed prisma major version", () => {
	const dir = project();
	mkdirSync(join(dir, "node_modules/prisma"), { recursive: true });
	writeFileSync(
		join(dir, "node_modules/prisma/package.json"),
		JSON.stringify({ name: "prisma", version: "6.19.3" }),
	);
	expect(installedPrismaMajor(dir)).toBe(6);
});

// Bun and pnpm link each package to its version's directory.
it("sees an upgrade that swaps the package's symlink", () => {
	const dir = project();
	const link = join(dir, "node_modules/prisma");
	for (const version of ["7.4.0", "8.0.1"]) {
		const store = join(dir, `store-${version}`);
		mkdirSync(store);
		writeFileSync(
			join(store, "package.json"),
			JSON.stringify({ name: "prisma", version }),
		);
		mkdirSync(join(dir, "node_modules"), { recursive: true });
		rmSync(link, { force: true });
		symlinkSync(store, link);
		expect(installedPrismaMajor(join(dir, "packages/prisma"))).toBe(
			Number(version[0]),
		);
	}
});

it("is undefined when prisma is not installed", () => {
	expect(installedPrismaMajor(project())).toBeUndefined();
});

it("waits for the database by its preset, whatever the service is keyed", () => {
	const wait = (key: string, service: ServiceConfig) =>
		databaseHealthCheck(resolveService(key, service));
	expect(
		wait("db", { port: 5432, docker: { kind: "preset", preset: "postgres" } }),
	).toBe("pg_isready");
	expect(wait("postgres", { port: 5432 })).toBe("pg_isready");
	expect(wait("db", { port: 5432, docker: { image: "postgres:16" } })).toBe(
		"tcp",
	);
	expect(wait("postgres", { port: 5432, healthCheck: false })).toBe(false);
});

it("names the Prisma commands that can lose data", () => {
	const on7 = (...args: string[]) => destructivePrismaAction(args, 7);
	expect(on7("migrate", "reset", "--force")).toContain("migrate reset");
	expect(on7("db", "push", "--accept-data-loss")).toContain(
		"--accept-data-loss",
	);
	expect(on7("db", "push", "--force-reset")).toContain("--force-reset");
	expect(on7("db", "push")).toBeUndefined();
	expect(on7("migrate", "dev")).toBeUndefined();
	expect(on7("studio")).toBeUndefined();
});

it("names Prisma 8's own destructive command, and leaves 7's to its refusal", () => {
	const on8 = (...args: string[]) => destructivePrismaAction(args, 8);
	expect(on8("db", "update", "--delete", "User")).toContain("--delete");
	expect(on8("--verbose", "db", "update", "--delete=User")).toContain(
		"--delete",
	);
	expect(on8("db", "update")).toBeUndefined();
	// Offline: it writes the drop into a migration to review.
	expect(on8("migration", "plan", "--delete", "User")).toBeUndefined();
	// Prisma 8 answers it with the command that replaced it.
	expect(on8("migrate", "reset")).toBeUndefined();
});

it("stops with exit 4 before Prisma when the database applied migrations the checkout lacks", async () => {
	const root = project();
	const squashed = join(root, "prisma/migrations/20250101000000_squashed");
	mkdirSync(squashed, { recursive: true });
	writeFileSync(join(squashed, "migration.sql"), "");
	const file = join(root, "applied.sqlite");
	using db = new Database(file);
	db.run(
		"CREATE TABLE _prisma_migrations AS SELECT column1 AS migration_name, 'then' AS finished_at, NULL AS rolled_back_at FROM (VALUES ('20240101000000_init'), ('20240201000000_users'))",
	);
	const env = createDevEnvironment(
		{ projectPrefix: "chain", services: { postgres: { port: 5432 } } },
		{ root },
	);
	const runner = createPrismaRunner(
		env,
		{ cwd: "." },
		async () => ({}),
		async () => {},
		() => true,
		{
			ensureComposeFile: () => {
				throw new Error("The database is already up");
			},
			composeModel: () => ({ services: {} }),
		},
	);
	const printed: string[] = [];
	const error = spyOn(console, "error").mockImplementation((line) => {
		printed.push(String(line));
	});
	try {
		const exit = await runner.run(["migrate", "deploy"], {
			env: { DATABASE_URL: `sqlite://${file}` },
		});
		expect(exit).toBe(PRISMA_SQUASHED_CHAIN_EXIT);
	} finally {
		error.mockRestore();
	}
	const output = printed.join("\n");
	expect(output).toContain(
		"applied 2 migrations this checkout no longer has (20240101000000_init, 20240201000000_users): the chain was squashed or rewritten.",
	);
	expect(output).toContain(
		"Only recreating the database gets past it, and that drops its data: bunx buncargo dev --reset --yes. Ask before running it.",
	);
	expect(output).not.toContain("Running: prisma");
});
