import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { optedIn, removeTempDir } from "../core/test-env.testing";
import { migrationsFor } from "./migrations-for";
import {
	checkMigrationGraph,
	checkMigrations,
	migrationHeads,
	PRISMA8_STATUS,
	planMigration,
	prisma8Advice,
	type RunPrisma,
} from "./prisma8";
import { installedPrismaMajor } from "./version";

// The real Prisma 8 CLI against a real Postgres: what its commands answer,
// which the unit tests take as given. `bun run test:integration-prisma` starts
// the server and passes its URL; installs Prisma from the npm registry.

const PRISMA = "8.0.1";
const server = process.env.BUNCARGO_TEST_PRISMA_SERVER ?? "";

/** Async, so the cases really run side by side. */
async function run(
	command: string[],
	cwd: string,
	env: Record<string, string> = {},
) {
	const { CI: _, ...inherited } = process.env;
	const child = Bun.spawn(command, {
		cwd,
		env: { ...inherited, ...env },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { exitCode, stdout, stderr };
}

const schema = (fields = "", types = "") => `// use prisma-8
capabilities {
  +postgres18
  +postgresDriver
}
${types}
model User {
  id    Int    @id @default(autoincrement())
  email String @unique
${fields}}
`;

const CONFIG = `import { defineConfig } from '@prisma/orm-postgres/config'
import { definePrismaConfig } from 'prisma/config'
export default definePrismaConfig({
	orm: defineConfig({
		contract: './schema.prisma',
		output: './contract',
		migrations: { dir: './migrations' },
		db: { connection: process.env.DATABASE_URL! },
	}),
})
`;

describe.skipIf(!optedIn("BUNCARGO_TEST_PRISMA"))("Prisma 8", () => {
	let base: string;
	let template: string;
	let count = 0;

	beforeAll(async () => {
		base = mkdtempSync(join(tmpdir(), "buncargo-prisma8-"));
		template = join(base, "template");
		mkdirSync(template);
		writeFileSync(join(template, "package.json"), '{"private":true}');
		writeFileSync(join(template, "prisma.config.ts"), CONFIG);
		writeFileSync(join(template, "schema.prisma"), schema());
		const packages = ["prisma", "@prisma/orm-postgres"];
		const added = await run(
			[process.execPath, "add", ...packages.map((name) => `${name}@${PRISMA}`)],
			template,
		);
		if (added.exitCode !== 0) throw new Error(added.stderr);
	}, 120_000);

	afterAll(() => {
		if (base) removeTempDir(base);
	});

	/** The first value `query` returns, if any. */
	async function sql(database: string, query: string): Promise<unknown> {
		const client = new Bun.SQL(`${server}/${database}`, { max: 1 });
		try {
			const [row] = await client.unsafe(query);
			return row && Object.values(row)[0];
		} finally {
			await client.close();
		}
	}

	/** A project of its own with an empty dev database. */
	async function project() {
		const name = `p${++count}`;
		const root = join(base, name);
		mkdirSync(root);
		for (const file of ["package.json", "prisma.config.ts", "schema.prisma"]) {
			cpSync(join(template, file), join(root, file));
		}
		symlinkSync(join(template, "node_modules"), join(root, "node_modules"));

		const createDatabase = async (database: string) => {
			await sql("postgres", `create database ${database}`);
			return `${server}/${database}`;
		};
		const env = { DATABASE_URL: await createDatabase(name) };
		const prisma: RunPrisma = async (args) => {
			const result = await run(
				["bunx", "--no-install", "prisma", ...args],
				root,
				env,
			);
			return { exitCode: result.exitCode, stdout: result.stdout };
		};
		const shell = (command: string) => run(["sh", "-c", command], root, env);
		/** What a start runs for `prisma: { cwd: "." }`. */
		const apply = (kind: "migrate" | "push", devDatabase: boolean) => {
			const config = { prisma: { cwd: "." } };
			const [migration] = migrationsFor(config, root, {
				schema: kind,
				devDatabase,
			});
			return shell(migration.command);
		};

		return {
			root,
			name,
			prisma,
			apply,
			empty: () => createDatabase(`${name}_empty${++count}`),
			edit: (fields: string, types?: string) =>
				writeFileSync(join(root, "schema.prisma"), schema(fields, types)),
			emit: () => prisma(["contract", "emit"], { captureStdout: true }),
			plan: async (migration: string) => {
				await prisma(["contract", "emit"], { captureStdout: true });
				return planMigration(prisma, root, migration, false);
			},
			columns: () =>
				sql(
					name,
					"select string_agg(column_name, ',' order by column_name) from information_schema.columns where table_name = 'User'",
				),
			advice: async (madeByPrisma7 = false) =>
				prisma8Advice({
					status: (await shell(PRISMA8_STATUS)).stdout,
					madeByPrisma7,
					cli: "bunx buncargo",
				}),
			ref: () => Bun.file(join(root, "migrations/app/refs/db.json")).exists(),
		};
	}

	it.concurrent(
		"plans, checks and applies a migration",
		async () => {
			const app = await project();
			expect(installedPrismaMajor(app.root)).toBe(8);

			expect((await app.plan("init")).status).toBe("created");
			expect(await checkMigrations(app.prisma, await app.empty())).toBe(0);
			expect((await app.plan("nothing")).status).toBe("unchanged");
			expect((await app.apply("migrate", true)).exitCode).toBe(0);
			expect(await app.columns()).toBe("email,id");
			expect(await app.ref()).toBe(true);
		},
		60_000,
	);

	it.concurrent(
		"plans twice with no start between, where Prisma's default would fork",
		async () => {
			const app = await project();
			await app.plan("init");
			await app.apply("migrate", true);

			app.edit("  name String?\n");
			expect((await app.plan("add_name")).status).toBe("created");
			app.edit("  name String?\n  age Int?\n");
			expect((await app.plan("add_age")).status).toBe("created");
			const checked = await checkMigrationGraph(app.prisma, () => []);
			expect(checked).toEqual({ problem: undefined, exitCode: 0, count: 3 });
			expect((await app.apply("migrate", true)).exitCode).toBe(0);
			expect(await app.columns()).toBe("age,email,id,name");
		},
		60_000,
	);

	it.concurrent(
		"finds a schema no migration contains, emitted or not",
		async () => {
			const app = await project();
			await app.plan("init");
			await app.apply("migrate", true);

			app.edit("  name String?\n");
			expect(await checkMigrations(app.prisma, await app.empty())).toBe(2);
			await app.emit();
			expect(await checkMigrations(app.prisma, await app.empty())).toBe(2);

			expect((await app.apply("migrate", true)).exitCode).not.toBe(0);
			expect(await app.advice()).toContain("prisma migration new <name>");
		},
		60_000,
	);

	it.concurrent(
		"pushes the contract without migrations, leaving the checkout alone",
		async () => {
			const app = await project();
			await app.emit();
			expect((await app.apply("push", false)).exitCode).toBe(0);
			expect(await app.columns()).toBe("email,id");
			expect(await app.ref()).toBe(false);

			// Without a terminal it refuses to lose data, and is not talked out of it.
			await sql(app.name, `insert into "User"(email) values ('a')`);
			app.edit("  name String?\n");
			await app.emit();
			await app.apply("push", false);
			app.edit("");
			await app.emit();
			expect((await app.apply("push", false)).exitCode).not.toBe(0);
			expect(await app.columns()).toBe("email,id,name");
		},
		60_000,
	);

	it.concurrent(
		"names db sign for a database Prisma 7 made, and works after it",
		async () => {
			const app = await project();
			app.edit(
				"  role pg.enum(Role)\n",
				'native_enum Role {\n  USER = "USER"\n}',
			);
			await app.plan("init");
			await sql(
				app.name,
				`create type "Role" as enum ('USER');
				create table "User"(id serial primary key, email text not null constraint "User_email_key" unique, role "Role" not null)`,
			);

			const failed = await app.apply("migrate", true);
			expect(failed.exitCode).not.toBe(0);
			// What predeploy recognises it by.
			expect(failed.stderr).toContain("MIGRATION.EXECUTION_FAILED");
			expect(failed.stderr).toContain("already exists");
			expect(await app.advice(true)).toContain("prisma db sign");

			const signed = await app.prisma(["db", "sign"], { captureStdout: true });
			expect(signed.exitCode).toBe(0);
			expect((await app.apply("migrate", true)).exitCode).toBe(0);
		},
		60_000,
	);

	it.concurrent(
		"sees parallel branches fork, and a database from the other one",
		async () => {
			const app = await project();
			await app.plan("init");
			const mine = await project();
			cpSync(join(app.root, "migrations"), join(mine.root, "migrations"), {
				recursive: true,
			});
			app.edit("  name String?\n");
			await app.plan("name");
			mine.edit("  age Int?\n");
			await mine.plan("age");

			const list = async (prisma: RunPrisma) => {
				const answer = await prisma(["migration", "list", "--json"], {
					captureStdout: true,
				});
				return JSON.parse(answer.stdout).result.spaces[0].migrations;
			};
			const theirs = await list(app.prisma);
			expect(migrationHeads(theirs)).toHaveLength(1);
			const checked = await checkMigrationGraph(mine.prisma, () => theirs);
			expect(checked.problem).toContain("2 different contracts");

			// The other branch's database, met by this checkout.
			expect((await app.apply("migrate", true)).exitCode).toBe(0);
			const swapped = await run(["sh", "-c", PRISMA8_STATUS], mine.root, {
				DATABASE_URL: `${server}/${app.name}`,
			});
			expect(
				prisma8Advice({
					status: swapped.stdout,
					madeByPrisma7: false,
					cli: "bunx buncargo",
				}),
			).toContain("prisma db update");
		},
		60_000,
	);
});
