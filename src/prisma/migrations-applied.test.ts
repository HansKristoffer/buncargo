import { expect, it } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveService } from "../config/resolve";
import { useTempDirs } from "../core/test-env.testing";
import { runMigrationsSequentially } from "../environment/migrations";
import {
	appliedMigrationCount,
	type MigrationRow,
	missingAppliedMigrations,
	readMigrationRows,
} from "./migrations-applied";

const tempDir = useTempDirs();

async function fixture() {
	const root = tempDir("buncargo-applied-");
	const dir = join(root, "db", "schema", "migrations");
	await mkdir(join(dir, "20260101_initial"), { recursive: true });
	await writeFile(join(dir, "20260101_initial", "migration.sql"), "SELECT 1;");
	await mkdir(join(dir, "not-a-migration"));
	return {
		root,
		dir,
		input: {
			root,
			prisma: { cwd: "db", migrations: "schema/migrations" },
			service: resolveService("postgres", { port: 5432 }),
			url: "postgresql://postgres:postgres@127.0.0.1:5432/dev",
		},
	};
}
const applied: MigrationRow = {
	migration_name: "20260101_initial",
	finished_at: new Date(),
	rolled_back_at: null,
};

for (const scenario of [
	"applied",
	"new",
	"fresh",
	"failed",
	"rolled-back",
	"unreadable",
	"custom-service",
] as const) {
	it(`migration deploy shortcut: ${scenario}`, async () => {
		const { dir, input } = await fixture();
		if (scenario === "new") {
			await mkdir(join(dir, "20260202_next"));
			await writeFile(join(dir, "20260202_next", "migration.sql"), "SELECT 2;");
		}
		if (scenario === "unreadable") await rm(dir, { recursive: true });
		if (scenario === "custom-service") {
			input.service = resolveService("custom", {
				port: 5432,
				docker: { image: "postgres:16" },
			});
		}

		const read = async () => {
			if (scenario === "fresh") {
				throw new Error('relation "_prisma_migrations" does not exist');
			}
			if (scenario === "failed") return [{ ...applied, finished_at: null }];
			if (scenario === "rolled-back") {
				return [{ ...applied, rolled_back_at: new Date() }];
			}
			return [applied];
		};

		const spawns: string[] = [];
		await runMigrationsSequentially(
			[{ name: "prisma", command: "deploy" }],
			async (command) => {
				spawns.push(command);
				return { exitCode: 0, stdout: "", stderr: "" };
			},
			async () => (await appliedMigrationCount(input, read)) !== undefined,
			console.error,
		);
		expect(spawns).toEqual(scenario === "applied" ? [] : ["deploy"]);
		if (scenario === "applied") {
			expect(await appliedMigrationCount(input, read)).toBe(1);
		}
	});
}

it("bounds a real SQL connection failure and honours cancellation", async () => {
	const { input } = await fixture();
	const probe = Bun.serve({
		port: 0,
		fetch: () => new Response("not postgres"),
	});
	// A port that was just free and now refuses connections.
	const port = probe.port;
	probe.stop(true);
	input.url = `postgresql://postgres:postgres@127.0.0.1:${port}/dev`;
	expect(await appliedMigrationCount(input, readMigrationRows)).toBeUndefined();
	const controller = new AbortController();
	controller.abort(new Error("cancelled"));
	await expect(readMigrationRows(input.url, controller.signal)).rejects.toThrow(
		"cancelled",
	);
});

// Cancelling the query raised a second error nothing could catch, and
// `runDevFlow` ends the run on one.
it("gives up on a server that never answers without a stray error", async () => {
	const { input } = await fixture();
	const closed = Promise.withResolvers<void>();
	const server = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: { data() {}, close: () => closed.resolve() },
	});
	const stray: unknown[] = [];
	const onStray = (error: unknown) => stray.push(error);
	process.on("uncaughtException", onStray);
	try {
		input.url = `postgresql://postgres:postgres@127.0.0.1:${server.port}/dev`;
		expect(
			await appliedMigrationCount(input, readMigrationRows),
		).toBeUndefined();
		await closed.promise;
		expect(stray).toEqual([]);
	} finally {
		process.off("uncaughtException", onStray);
		server.stop(true);
	}
});

it("executes the migration query through Bun SQL and falls back on an absent table", async () => {
	const { Database } = await import("bun:sqlite");
	const { root, input } = await fixture();
	const file = join(root, "migration-state.sqlite");
	const db = new Database(file);
	try {
		const read = () => readMigrationRows(`sqlite://${file}`);
		expect(await appliedMigrationCount(input, read)).toBeUndefined();
		db.run(
			"CREATE TABLE _prisma_migrations (migration_name TEXT, finished_at TEXT, rolled_back_at TEXT)",
		);
		db.run("INSERT INTO _prisma_migrations VALUES (?, ?, NULL)", [
			applied.migration_name,
			"2026-01-01",
		]);
		expect(await appliedMigrationCount(input, read)).toBe(1);
		db.run("INSERT INTO _prisma_migrations VALUES ('failed', NULL, NULL)");
		expect(await appliedMigrationCount(input, read)).toBeUndefined();
	} finally {
		db.close();
	}
});

// A branch squashed the chain: the database finished migrations the checkout
// no longer has, which only a reset gets past.
it("names the migrations the database applied that the checkout no longer has", async () => {
	const { dir, input } = await fixture();
	const rows: MigrationRow[] = [
		applied,
		{ ...applied, migration_name: "20250101_squashed_away" },
		// Rolled back: nothing of it is in the database.
		{
			...applied,
			migration_name: "20250202_undone",
			rolled_back_at: new Date(),
		},
	];
	expect(
		await missingAppliedMigrations(input.url, dir, async () => rows),
	).toEqual(["20250101_squashed_away"]);
	expect(
		await missingAppliedMigrations(input.url, dir, async () => [applied]),
	).toEqual([]);
	// Prisma decides when the database cannot say.
	expect(
		await missingAppliedMigrations(input.url, dir, async () => {
			throw new Error('relation "_prisma_migrations" does not exist');
		}),
	).toBeUndefined();
});
