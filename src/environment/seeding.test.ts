import { describe, expect, it } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePorts, useTempDirs } from "../core/test-env.testing";
import type { DevEnvVarsApi } from "./env-vars";
import {
	resolveBunSeedSpecifier,
	runSeedIfNeeded,
	type SeedContext,
} from "./seeding";
import { TERMINAL_OUTPUT } from "./status-output";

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

	it("passes secrets: false in checkTable's internal exec call", async () => {
		const [unusedPort] = freePorts(1);
		const calls: { cmd: string; options?: Record<string, unknown> }[] = [];
		const ctx: SeedContext = {
			root: tmpdir(),
			urls: { postgres: `postgres://127.0.0.1:${unusedPort}/app` },
			output: TERMINAL_OUTPUT,
			config: {
				seed: {
					command: "exit 0",
					check: async ({ checkTable }) => checkTable("users"),
				},
			},
		};
		const envVars = {
			buildEnvVars: () => ({}),
			resolveSecrets: async () => ({}),
			getHookContext: () => ({}),
			exec: async (cmd: string, options?: Record<string, unknown>) => {
				calls.push({ cmd, options });
				return { exitCode: 0, stdout: "3\n", stderr: "" };
			},
		} as unknown as DevEnvVarsApi;

		const outcome = await runSeedIfNeeded(ctx, envVars, { verbose: false });
		expect(outcome.status).toBe("not-needed");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.options?.secrets).toBe(false);
	});
});

describe("a Bun seed script", () => {
	const tempDir = useTempDirs();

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
