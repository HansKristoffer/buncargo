import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
	checkMigrationGraph,
	checkMigrations,
	type MigrationEdge,
	migrationForkProblem,
	migrationHeads,
	planMigration,
	prisma8Advice,
	type RunPrisma,
} from "./prisma8";

// What the real CLI answers is `prisma8.integration.test.ts`; here is what
// buncargo makes of it.

let printed: string[] = [];
let errors: ReturnType<typeof spyOn>;
beforeEach(() => {
	printed = [];
	errors = spyOn(console, "error").mockImplementation((message) => {
		printed.push(String(message));
	});
});
afterEach(() => errors.mockRestore());

const edge = (
	dirName: string,
	from: string | null | undefined,
	to: string,
): MigrationEdge => ({ dirName, from, to });

const init = edge("1_init", undefined, "a");
const users = edge("2_users", "a", "b");
const orders = edge("2_orders", "a", "c");

/** A Prisma that answers each command (its first two words) with this document. */
function prismaAnswering(
	answers: Record<string, { exitCode?: number; document?: unknown }>,
) {
	const ran: string[] = [];
	const run: RunPrisma = async (args) => {
		ran.push(args.join(" "));
		const answer = answers[args.slice(0, 2).join(" ")] ?? {};
		return {
			exitCode: answer.exitCode ?? 0,
			stdout: answer.document ? JSON.stringify(answer.document) : "",
		};
	};
	return { run, ran };
}

const listing = (...migrations: MigrationEdge[]) => ({
	document: { result: { spaces: [{ spaceId: "app", migrations }] } },
});
const failing = (code: string, exitCode = 2) => ({
	exitCode,
	document: { error: { code, summary: "No.", why: "Because." } },
});

describe("migrationHeads", () => {
	it("is where the chain ends", () => {
		expect(migrationHeads([init, users])).toEqual([
			{ hash: "b", folders: ["2_users"] },
		]);
		expect(migrationHeads([])).toEqual([]);
	});

	it("counts a data migration, which stays at its contract, as no step", () => {
		const data = edge("3_backfill", "b", "b");
		expect(migrationHeads([init, users, data])).toEqual([
			{ hash: "b", folders: ["2_users", "3_backfill"] },
		]);
	});

	it("has one head for a squash beside the chain it replaces", () => {
		const squash = edge("3_squash", null, "b");
		expect(migrationHeads([init, users, squash])).toHaveLength(1);
	});

	it("names both sides of a fork", () => {
		expect(migrationForkProblem([init, users])).toBeUndefined();
		expect(migrationForkProblem([init, users, orders])).toContain(
			"2 different contracts (2_orders; 2_users)",
		);
	});
});

describe("planMigration", () => {
	it("plans from where the migrations end, not from Prisma's default", async () => {
		const prisma = prismaAnswering({
			"migration list": listing(init, users),
			"migration plan": {
				document: { result: { noOp: false, path: "migrations/app/3_x" } },
			},
		});

		expect(await planMigration(prisma.run, "/repo/db", "x", false)).toEqual({
			status: "created",
			path: "/repo/db/migrations/app/3_x",
		});
		expect(prisma.ran.at(-1)).toBe(
			"migration plan --name x --from b --json --no-interactive",
		);
	});

	it("says a contract with nothing new is unchanged", async () => {
		const prisma = prismaAnswering({
			"migration list": listing(init),
			"migration plan": { document: { result: { noOp: true } } },
		});
		expect(await planMigration(prisma.run, "/repo", "x", false)).toEqual({
			status: "unchanged",
		});
	});

	it("refuses to plan on top of a fork", async () => {
		const prisma = prismaAnswering({
			"migration list": listing(init, users, orders),
		});
		expect(await planMigration(prisma.run, "/repo", "x", false)).toEqual({
			status: "failed",
			exitCode: 1,
		});
		expect(prisma.ran).toHaveLength(1);
	});

	it("asks for the start when a rollback closes the graph", async () => {
		const prisma = prismaAnswering({
			"migration list": listing(users, edge("3_undo", "b", "a")),
		});
		expect(await planMigration(prisma.run, "/repo", "x", false)).toEqual({
			status: "failed",
			exitCode: 1,
		});
		expect(prisma.ran).toHaveLength(1);
		expect(printed.join("\n")).toContain("--from <migration folder>");
	});

	it("leaves a question about losing data to the user", async () => {
		const prisma = prismaAnswering({
			"migration list": listing(init),
			"migration plan": failing("CLI.CONSENT_REQUIRED"),
		});
		const result = await planMigration(prisma.run, "/repo", "x", false);

		expect(result).toEqual({ status: "failed", exitCode: 2 });
		expect(printed.join("\n")).toContain("Because.");
		expect(printed.join("\n")).toContain(
			"bunx buncargo prisma migration plan --name x --from a",
		);
	});
});

describe("checkMigrations", () => {
	const emitted = (storageHash: string) => ({
		document: { result: { contract: { storageHash } } },
	});
	const migrated = (storageHash: string) => ({
		document: { result: { signature: { storageHash } } },
	});
	const check = (answers: Parameters<typeof prismaAnswering>[0]) =>
		checkMigrations(prismaAnswering(answers).run, "postgresql://localhost/x");

	const inSync = { "contract emit": emitted("b"), "db migrate": migrated("b") };
	const cases = [
		{ name: "the migrations reach the schema", answers: inSync, exitCode: 0 },
		{
			name: "no migration leads to the contract",
			answers: {
				...inSync,
				"db migrate": failing("MIGRATION.PATH_UNREACHABLE"),
			},
			exitCode: 2,
		},
		{
			name: "the committed contract is older than the schema",
			answers: { ...inSync, "contract emit": emitted("c") },
			exitCode: 2,
		},
		{
			name: "the database is not what the contract says",
			answers: { ...inSync, "db verify": { exitCode: 4 } },
			exitCode: 2,
		},
		// 2 is Prisma's "could not run": passed on, it would read as drift.
		{
			name: "Prisma could not verify",
			answers: { ...inSync, "db verify": { exitCode: 2 } },
			exitCode: 1,
		},
		{
			name: "a migration fails",
			answers: {
				...inSync,
				"db migrate": failing("MIGRATION.EXECUTION_FAILED"),
			},
			exitCode: 1,
		},
		{
			name: "the schema does not emit",
			answers: {
				...inSync,
				"contract emit": failing("CONTRACT.SOURCE_LOAD_FAILED"),
			},
			exitCode: 1,
		},
		{
			name: "Prisma answers in another shape",
			answers: { ...inSync, "contract emit": { document: { result: {} } } },
			exitCode: 1,
		},
	];
	for (const { name, answers, exitCode } of cases) {
		it(`exits ${exitCode} when ${name}`, async () => {
			expect(await check(answers)).toBe(exitCode);
		});
	}
});

describe("checkMigrationGraph", () => {
	it("fails on a fork with the base branch, which Prisma's own check passes", async () => {
		const prisma = prismaAnswering({ "migration list": listing(init, users) });
		const result = await checkMigrationGraph(prisma.run, () => [orders]);
		expect(result.exitCode).toBe(1);
		expect(result.problem).toContain("2_orders; 2_users");
	});

	it("fails when Prisma's own check does", async () => {
		const prisma = prismaAnswering({ "migration check": { exitCode: 4 } });
		const result = await checkMigrationGraph(prisma.run, () => []);
		expect(result.exitCode).toBe(1);
	});
});

describe("prisma8Advice", () => {
	const advice = (origin: string, state: string, madeByPrisma7 = false) =>
		prisma8Advice({
			status: JSON.stringify({
				result: { spaces: [{ spaceId: "app", origin, state }] },
			}),
			madeByPrisma7,
			cli: "bunx buncargo",
		});

	it("names the command for each state a deploy stops in", () => {
		expect(advice("unsigned", "pending", true)).toContain(
			"bunx buncargo prisma db sign",
		);
		expect(advice("signature-not-in-graph", "no-path")).toContain(
			"bunx buncargo prisma db update",
		);
		const ahead = "bunx buncargo prisma migration new <name>";
		expect(advice("signed", "no-path")).toContain(ahead);
		// A fresh database.
		expect(advice("unsigned", "no-path")).toContain(ahead);
	});

	it("says nothing about a migration that simply failed", () => {
		expect(advice("signed", "pending")).toBeUndefined();
		// An empty database, not one Prisma 7 made.
		expect(advice("unsigned", "pending")).toBeUndefined();
		expect(
			prisma8Advice({ status: "boom", madeByPrisma7: true, cli: "x" }),
		).toBeUndefined();
	});
});
