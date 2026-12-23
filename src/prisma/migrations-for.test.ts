import { expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTempDirs } from "../core/test-env.testing";
import { migrationsFor, prismaApplyCommand } from "./migrations-for";

const tempDir = useTempDirs();
const migrate = { schema: "migrate", devDatabase: true } as const;

/** A checkout whose `db` directory has this Prisma installed. */
function withPrisma(version: string): string {
	const root = tempDir("buncargo-prisma-");
	const dir = join(root, "db/node_modules/prisma");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({ name: "prisma", version }),
	);
	return root;
}

it("runs Prisma's migrations before the declared ones, only with its database", () => {
	const config = {
		prisma: { cwd: "db", service: "main" },
		migrations: [{ name: "clickhouse", command: "bun ch:migrate" }],
	};
	const applied = (root: string) => migrationsFor(config, root, migrate);

	expect(applied(withPrisma("7.4.0"))).toEqual([
		{
			name: "prisma",
			command: "bunx --no-install prisma migrate deploy",
			cwd: "db",
			requiredServices: ["main"],
		},
		{ name: "clickhouse", command: "bun ch:migrate" },
	]);
	expect(applied(withPrisma("8.0.1"))[0]?.command).toBe(
		"bunx --no-install prisma db migrate",
	);
	expect(migrationsFor({}, "/nowhere", migrate)).toEqual([]);
});

// `refs/db.json` in the checkout names what the dev database last reached.
it("moves Prisma 8's db ref only for migrations of the dev database", () => {
	const command = (schema: "migrate" | "push", devDatabase: boolean) =>
		prismaApplyCommand({ prisma8: true, schema, devDatabase }).replace(
			"bunx --no-install prisma ",
			"",
		);
	expect(command("migrate", true)).toBe("db migrate");
	expect(command("migrate", false)).toBe("db migrate --no-advance-ref");
	expect(command("push", true)).toBe("db update --no-advance-ref");
	expect(command("push", false)).toBe("db update --no-advance-ref");
});
