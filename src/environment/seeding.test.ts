import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useTempDirs } from "../core/test-env.testing";
import type { ExecOptions } from "../types";
import type { DevEnvVarsApi } from "./env-vars";
import {
	resolveBunSeedSpecifier,
	runSeedIfNeeded,
	SeedCheckError,
	type SeedContext,
	tableHasRows,
} from "./seeding";
import { TERMINAL_OUTPUT } from "./status-output";

const tempDir = useTempDirs();

describe("resolveBunSeedSpecifier", () => {
	it("extracts a Bun script path", () => {
		expect(resolveBunSeedSpecifier("bun run ./scripts/seed.ts")).toBe(
			"./scripts/seed.ts",
		);
		expect(resolveBunSeedSpecifier("bun ./scripts/seed.ts")).toBe(
			"./scripts/seed.ts",
		);
	});

	it("ignores package.json script names", () => {
		expect(resolveBunSeedSpecifier("bun run db:seed")).toBeUndefined();
	});
});

function stubSeedContext(input: {
	root: string;
	command: string;
	cwd?: string;
	env?: Record<string, string>;
	check?: () => Promise<boolean>;
}): {
	ctx: SeedContext;
	envVars: DevEnvVarsApi;
} {
	const ctx: SeedContext = {
		root: input.root,
		urls: {},
		output: TERMINAL_OUTPUT,
		config: {
			seed: {
				command: input.command,
				...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
				check: input.check,
			},
		},
	};
	const envVars = {
		buildEnvVars: () => input.env ?? {},
		resolveSecrets: async () => ({}),
		getHookContext: () => ({}),
		exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
	} as unknown as DevEnvVarsApi;
	return { ctx, envVars };
}

describe("runSeedIfNeeded", () => {
	it("reports a missing seed block instead of guessing a command", async () => {
		const ctx: SeedContext = {
			root: "/",
			urls: {},
			output: TERMINAL_OUTPUT,
			config: {},
		};
		const envVars = {} as unknown as DevEnvVarsApi;

		expect(await runSeedIfNeeded(ctx, envVars)).toEqual({
			status: "not-configured",
		});
	});

	it("honors seed.check unless force is set", async () => {
		const { ctx, envVars } = stubSeedContext({
			root: tmpdir(),
			command: "exit 0",
			check: async () => false,
		});

		expect(
			(await runSeedIfNeeded(ctx, envVars, { verbose: false })).status,
		).toBe("not-needed");
		expect(
			(await runSeedIfNeeded(ctx, envVars, { verbose: false, force: true }))
				.status,
		).toBe("succeeded");
	});

	it("hands each line of the seed's output to onOutputLine", async () => {
		const { ctx, envVars } = stubSeedContext({
			root: tmpdir(),
			command: "echo planted; echo oops >&2",
		});
		const lines: string[] = [];

		const outcome = await runSeedIfNeeded(ctx, envVars, {
			onOutputLine: (line) => lines.push(line),
		});

		expect(outcome.status).toBe("succeeded");
		expect(lines.sort()).toEqual(["oops", "planted"]);
	});

	it("returns the failed outcome without throwing", async () => {
		const { ctx, envVars } = stubSeedContext({
			root: tmpdir(),
			command: "exit 3",
		});

		const outcome = await runSeedIfNeeded(ctx, envVars, { verbose: false });
		expect(outcome.status).toBe("failed");
		if (outcome.status === "failed") {
			expect(outcome.result.exitCode).toBe(3);
		}
	});

	// An agent re-ran a 200-second `dev` twice with `grep -B5 -A25` to find
	// which seeder failed: the failure now carries the seed's last lines.
	it("keeps the last lines of a failed seed, in order", async () => {
		const { ctx, envVars } = stubSeedContext({
			root: tmpdir(),
			command:
				"for i in $(seq 1 30); do echo step $i; done; echo 'dataQualityDuplicatesSeeder: MISSING_SECRETS'; exit 1",
		});
		const lines: string[] = [];

		const outcome = await runSeedIfNeeded(ctx, envVars, {
			onOutputLine: (line) => lines.push(line),
		});

		if (outcome.status !== "failed") throw new Error(outcome.status);
		expect(outcome.command).toContain("seq 1 30");
		expect(outcome.tail).toHaveLength(20);
		expect(outcome.tail.at(-1)).toBe(
			"dataQualityDuplicatesSeeder: MISSING_SECRETS",
		);
		expect(outcome.tail[0]).toBe("step 12");
		expect(lines).toHaveLength(31);

		const quiet = await runSeedIfNeeded(ctx, envVars, { verbose: false });
		if (quiet.status !== "failed") throw new Error(quiet.status);
		expect(quiet.tail.at(-1)).toBe(
			"dataQualityDuplicatesSeeder: MISSING_SECRETS",
		);
	});
});

/** One Postgres protocol message: its type, its length, its body. */
function pgMessage(type: string, body: string): Buffer {
	const head = Buffer.alloc(5);
	head.write(type);
	head.writeInt32BE(body.length + 4, 1);
	return Buffer.concat([head, Buffer.from(body, "latin1")]);
}

describe("checkTable", () => {
	const servers: { stop(force: boolean): void }[] = [];
	afterEach(() => {
		for (const server of servers.splice(0)) server.stop(true);
	});

	/** A Postgres URL whose server refuses every login with `sqlState`. */
	function refusingUrl(sqlState: string): string {
		const server = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				data(socket) {
					const fields = `SFATAL\0C${sqlState}\0Mrefused with ${sqlState}\0\0`;
					socket.end(pgMessage("E", fields));
				},
			},
		});
		servers.push(server);
		return `postgres://app:hunter2@127.0.0.1:${server.port}/app`;
	}

	type PsqlAnswer = { exitCode: number; stdout: string; stderr: string };
	const psqlError = (stderr: string): PsqlAnswer => ({
		exitCode: 1,
		stdout: "",
		stderr,
	});

	/** Seed when `checkTable("users")` says so; psql gives `answers` in turn. */
	async function seedWith(url: string, answers: readonly PsqlAnswer[] = []) {
		const root = tempDir("buncargo-check-table-");
		const psql: { cmd: string; options: ExecOptions }[] = [];
		const lines: string[] = [];
		const ctx: SeedContext = {
			root,
			urls: { postgres: url },
			output: TERMINAL_OUTPUT,
			config: {
				seed: {
					command: "touch seeded",
					check: ({ checkTable }) => checkTable("users"),
				},
			},
		};
		const envVars = {
			buildEnvVars: () => ({}),
			resolveSecrets: async () => ({}),
			getHookContext: () => ({}),
			exec: async (cmd: string, options: ExecOptions) => {
				psql.push({ cmd, options });
				const answer = answers[psql.length - 1];
				if (!answer) throw new Error("psql ran more often than expected");
				return answer;
			},
		} as unknown as DevEnvVarsApi;

		const result = await runSeedIfNeeded(ctx, envVars, {
			onOutputLine: (line) => lines.push(line),
		}).then(
			(outcome) => outcome.status,
			(error: unknown) => error,
		);
		return { result, psql, lines, seeded: existsSync(join(root, "seeded")) };
	}

	it("asks psql when Bun.SQL gets no answer, without secrets or the password in its command", async () => {
		const run = await seedWith(refusingUrl("28P01"), [
			{ exitCode: 0, stdout: "1\n", stderr: "" },
		]);
		expect(run.result).toBe("not-needed");
		expect(run.psql[0]?.options.secrets).toBe(false);
		expect(run.psql[0]?.cmd).not.toContain("hunter2");
	});

	it("seeds an empty and an undefined table", async () => {
		const empty = { exitCode: 0, stdout: "", stderr: "" };
		expect((await seedWith(refusingUrl("28P01"), [empty])).seeded).toBe(true);
		expect((await seedWith(refusingUrl("42P01"))).seeded).toBe(true);
		expect((await seedWith(refusingUrl("3D000"))).seeded).toBe(true);
		const undefinedTable = psqlError(
			'ERROR:  42P01: relation "users" does not exist\nLINE 1: ...',
		);
		expect(
			(await seedWith(refusingUrl("28P01"), [undefinedTable])).seeded,
		).toBe(true);
	});

	it("refuses to seed a database it could not check", async () => {
		const run = await seedWith(refusingUrl("28P01"), [
			psqlError("/bin/sh: psql: not found\n"),
		]);
		expect(run.seeded).toBe(false);
		expect(run.result).toBeInstanceOf(SeedCheckError);
		const error = run.result as SeedCheckError;
		expect(error.failureCode).toBe("SEED_FAILED");
		expect(error.message).toContain('table "users" of service "postgres"');
		expect(error.message).toContain("refused with 28P01");
		expect(error.message).toContain("psql: not found");
		expect(error.message).not.toContain("hunter2");
		// `buncargo logs seed` is where `wait --seed` sends people.
		expect(run.lines.join("\n")).toContain("refused with 28P01");
	});

	it("asks a database that is still starting again", async () => {
		const run = await seedWith(refusingUrl("57P03"), [
			psqlError("FATAL:  57P03: the database system is starting up"),
			{ exitCode: 0, stdout: "1\n", stderr: "" },
		]);
		expect(run.result).toBe("not-needed");
		expect(run.psql).toHaveLength(2);
	});

	it("gives up on a server that never answers once its time is over", async () => {
		const server = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: { data() {} },
		});
		servers.push(server);
		const answer = tableHasRows({
			url: `postgres://app@127.0.0.1:${server.port}/app`,
			tableName: "users",
			exec: async () => psqlError("timeout expired"),
			signal: new AbortController().signal,
			timeoutMs: 100,
			attemptMs: 50,
		});
		await expect(answer).rejects.toThrow("timed out");
	});

	it("seeds a service that is not Postgres without asking psql", async () => {
		const run = await seedWith("http://127.0.0.1:8080");
		expect(run.seeded).toBe(true);
		expect(run.psql).toEqual([]);
	});
});

describe("a Bun seed script", () => {
	it("exits after a module that leaves open handles", async () => {
		const root = tempDir("buncargo-seed-");
		const seedPath = join(root, "seed.ts");
		writeFileSync(
			seedPath,
			`await Bun.write(${JSON.stringify(join(root, "ok.txt"))}, "ok")\nsetInterval(() => {}, 60_000)\n`,
		);

		const { ctx, envVars } = stubSeedContext({
			root,
			command: "bun run ./seed.ts",
		});
		const outcome = await runSeedIfNeeded(ctx, envVars, { verbose: false });

		expect(outcome.status).toBe("succeeded");
		expect(await Bun.file(join(root, "ok.txt")).text()).toBe("ok");
	});

	it("runs in a relative seed.cwd with the checkout's full environment", async () => {
		const root = tempDir("buncargo-seed-rel-cwd-");
		const seedDir = join(root, "packages", "seeder");
		mkdirSync(seedDir, { recursive: true });
		const reportPath = join(root, "report.json");
		writeFileSync(
			join(seedDir, "seed.ts"),
			`await Bun.write(${JSON.stringify(reportPath)}, JSON.stringify({ cwd: process.cwd(), gcloud: process.env.GCLOUD_PROJECT, api: process.env.API_LOOPBACK_URL }));\n`,
		);

		const { ctx, envVars } = stubSeedContext({
			root,
			cwd: "packages/seeder",
			command: "bun run ./seed.ts",
			env: {
				GCLOUD_PROJECT: "demo-kanpla",
				API_LOOPBACK_URL: "http://127.0.0.1:4100",
			},
		});
		const outcome = await runSeedIfNeeded(ctx, envVars, { verbose: false });

		expect(outcome.status).toBe("succeeded");
		const report = JSON.parse(await Bun.file(reportPath).text());
		expect(realpathSync(report.cwd)).toBe(realpathSync(seedDir));
		expect(report.gcloud).toBe("demo-kanpla");
		expect(report.api).toBe("http://127.0.0.1:4100");
	});

	it("runs in an absolute external seed.cwd while still injecting the active checkout's env", async () => {
		const root = tempDir("buncargo-seed-root-");
		const externalSeedDir = tempDir("buncargo-seed-external-");
		const reportPath = join(externalSeedDir, "report.json");
		writeFileSync(
			join(externalSeedDir, "seed.ts"),
			`await Bun.write(${JSON.stringify(reportPath)}, JSON.stringify({ cwd: process.cwd(), firestore: process.env.FIRESTORE_EMULATOR_HOST, gcloud: process.env.GCLOUD_PROJECT }));\n`,
		);

		const { ctx, envVars } = stubSeedContext({
			root,
			cwd: externalSeedDir,
			command: "bun run ./seed.ts",
			env: {
				FIRESTORE_EMULATOR_HOST: "127.0.0.1:8180",
				GCLOUD_PROJECT: "demo-kanpla",
			},
		});
		const outcome = await runSeedIfNeeded(ctx, envVars, { verbose: false });

		expect(outcome.status).toBe("succeeded");
		const report = JSON.parse(await Bun.file(reportPath).text());
		expect(realpathSync(report.cwd)).toBe(realpathSync(externalSeedDir));
		expect(report.firestore).toBe("127.0.0.1:8180");
		expect(report.gcloud).toBe("demo-kanpla");
	});
});
