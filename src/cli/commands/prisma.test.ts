import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runSync } from "../../core/process/exec";
import type { RunEntry } from "../../core/run-registry";
import {
	envWith,
	fakeBinary,
	NOT_CI,
	useTempDirs,
} from "../../core/test-env.testing";
import { standInForWatchdog } from "../../core/watchdog.testing";
import { PRISMA_SQUASHED_CHAIN_EXIT } from "../../prisma/migration-chain";
import type { MigrationRow } from "../../prisma/migrations-applied";
import { CLI, runCli } from "../cli.testing";

describe("buncargo prisma", () => {
	const tempDir = useTempDirs();

	/**
	 * A checkout whose `docker` answers everything and whose Prisma CLI is a
	 * script: it prints a migration to stdout, and records what it saw while
	 * it ran (the variables, the run registry) for the test to read. This
	 * process stands in for the watchdog, whose sweep would retire the released
	 * run while the test reads it.
	 */
	async function checkout(prismaConfig = "{}", prismaMajor = 7) {
		const root = tempDir("buncargo-prisma-");
		const bin = join(root, "packages/prisma/node_modules/.bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({ workspaces: [] }),
		);
		writeFileSync(
			join(root, "dev.config.ts"),
			`export default {projectPrefix:'prismacli',services:{postgres:{port:5432,healthCheck:false}},apps:{},prisma:${prismaConfig},unsetEnv:['CLAUDECODE']};`,
		);
		// One container for the service, so Prisma's scratch database is "created".
		fakeBinary(
			root,
			"docker",
			`case "$*" in\n  "ps "*"{{.ID}}") echo c0ffee ;;\nesac\nexit 0\n`,
		);
		fakeBinary(
			bin,
			"prisma",
			`printf '%s' "$CLAUDECODE" > "${root}/claudecode"\nprintf '%s' "$DATABASE_URL_DIRECT" > "${root}/direct-url"\ncp "$HOME/.buncargo/runs.json" "${root}/runs.during.json"\nprintf 'CREATE TABLE "user" ();\\n'\nexit "\${STUB_PRISMA_EXIT:-0}"\n`,
		);
		const installed = join(root, "packages/prisma/node_modules/prisma");
		mkdirSync(installed, { recursive: true });
		writeFileSync(
			join(installed, "package.json"),
			JSON.stringify({ name: "prisma", version: `${prismaMajor}.0.1` }),
		);
		await standInForWatchdog(join(root, "home"));
		return root;
	}

	/**
	 * A preload for the CLI under test: its applied-migrations reader returns
	 * `rows` instead of querying the database, which no test here runs.
	 */
	function stubMigrationRows(root: string, rows: MigrationRow[]): string {
		const preload = join(root, "stub-migration-rows.ts");
		writeFileSync(
			preload,
			`import { plugin } from "bun";
const rows = ${JSON.stringify(rows)};
const real = "export async function readMigrationRows(";
const stub = "export async function readMigrationRows() { return " + JSON.stringify(rows) + "; }\\n";
plugin({
	name: "stub-migration-rows",
	setup(build) {
		build.onLoad({ filter: /prisma\\/migrations-applied\\.ts$/ }, async ({ path }) => {
			const source = await Bun.file(path).text();
			if (!source.includes(real)) throw new Error("readMigrationRows moved: update the stub");
			return { loader: "ts", contents: source.replace(real, stub + "async function realReadMigrationRows(") };
		});
	},
});
`,
		);
		return preload;
	}

	/** The CLI as an agent runs it: no terminal, not CI. */
	function prisma(
		root: string,
		args: string[],
		extraEnv: Record<string, string> = {},
		preload?: string,
	) {
		const env = {
			...NOT_CI,
			HOME: join(root, "home"),
			BUNCARGO_CONTAINER_BINARY: join(root, "docker"),
			CLAUDECODE: "1",
			...extraEnv,
		};
		if (!preload) return runCli(root, ["prisma", ...args], { env });
		const [bun = process.execPath, ...bin] = CLI;
		return runSync([bun, "--preload", preload, ...bin, "prisma", ...args], {
			cwd: root,
			env: envWith(env),
		});
	}

	const readRuns = (path: string) =>
		(JSON.parse(readFileSync(path, "utf-8")) as { runs: RunEntry[] }).runs;

	it("claims the database while Prisma runs and releases it after", async () => {
		const root = await checkout();

		const result = prisma(root, ["studio"]);

		expect(result.exitCode).toBe(0);
		const [during] = readRuns(join(root, "runs.during.json"));
		expect(during?.services?.map((service) => service.name)).toEqual([
			"postgres",
		]);
		expect(during?.lifecycle.state).toBe("live");
		const [after] = readRuns(join(root, "home/.buncargo/runs.json"));
		expect(after?.sessionId).toBe(during?.sessionId);
		expect(after?.lifecycle.state).toBe("released");
	});

	it("leaves stdout to Prisma, byte for byte", async () => {
		const result = prisma(await checkout(), ["migrate", "diff", "--script"]);

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe('CREATE TABLE "user" ();\n');
	});

	it("keeps the variables Prisma's agent guard reads, despite unsetEnv", async () => {
		const root = await checkout();

		prisma(root, ["migrate", "status"]);

		expect(readFileSync(join(root, "claudecode"), "utf-8")).toBe("1");
	});

	it("refuses migrate reset without a terminal unless --yes", async () => {
		const root = await checkout();

		const refused = prisma(root, ["migrate", "reset"]);
		expect(refused.exitCode).not.toBe(0);
		expect(refused.stderr).toContain("Refusing without a terminal");
		expect(existsSync(join(root, "runs.during.json"))).toBe(false);

		const confirmed = prisma(root, ["migrate", "reset", "--yes"]);
		expect(confirmed.exitCode).toBe(0);
		expect(existsSync(join(root, "runs.during.json"))).toBe(true);
	});

	// A CI database is disposable, and its pipelines pass no --yes.
	it("runs migrate reset in CI without --yes", async () => {
		const root = await checkout();

		const result = prisma(root, ["migrate", "reset"], { CI: "true" });

		expect(result.exitCode).toBe(0);
		expect(existsSync(join(root, "runs.during.json"))).toBe(true);
	});

	it("writes a migration without a terminal, after the newest one, and prints its path", async () => {
		const root = await checkout();
		// A folder from a clock ahead of this one: the new one still applies last.
		const migrations = join(root, "packages/prisma/prisma/migrations");
		mkdirSync(join(migrations, "20990101000000_init"), { recursive: true });
		writeFileSync(join(migrations, "20990101000000_init/migration.sql"), "");

		// `migrate diff --exit-code` exits 2 when the schema has changes.
		const result = prisma(root, ["migration", "new", "add_x"], {
			STUB_PRISMA_EXIT: "2",
		});

		expect(result.exitCode).toBe(0);
		const folder = join(migrations, "20990101000001_add_x");
		expect(result.stdout).toBe(`${folder}\n`);
		expect(readFileSync(join(folder, "migration.sql"), "utf-8")).toBe(
			'CREATE TABLE "user" ();\n',
		);
	});

	it("writes nothing when the schema has no changes", async () => {
		const root = await checkout();

		const result = prisma(root, ["migration", "new", "add_x"]);

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("no migration was written");
		expect(existsSync(join(root, "packages/prisma/prisma/migrations"))).toBe(
			false,
		);
	});

	const inheritedUrl = {
		DATABASE_URL_DIRECT: "postgresql://admin:hunter2@db.example.com:6543/prod",
	};

	it("warns about an inherited URL to another server, without its credentials", async () => {
		const warned = prisma(
			await checkout(),
			["migrate", "status"],
			inheritedUrl,
		);

		expect(warned.exitCode).toBe(0);
		expect(warned.stderr).toContain(
			"DATABASE_URL_DIRECT points at db.example.com:6543",
		);
		expect(warned.stderr).not.toContain("hunter2");
	});

	it("refuses a destructive command while an inherited URL points at another server", async () => {
		const root = await checkout();

		const refused = prisma(root, ["migrate", "reset", "--yes"], inheritedUrl);
		expect(refused.exitCode).toBe(1);
		expect(refused.stderr).toContain("Refusing while DATABASE_URL_DIRECT");
		expect(refused.stderr).not.toContain("hunter2");
		expect(existsSync(join(root, "runs.during.json"))).toBe(false);
	});

	it("points every prisma.urlEnvVar name at the checkout's database", async () => {
		const root = await checkout(
			'{urlEnvVar:["DATABASE_URL","DATABASE_URL_DIRECT"]}',
		);

		const result = prisma(root, ["migrate", "status"], {
			DATABASE_URL_DIRECT:
				"postgresql://admin:hunter2@db.example.com:6543/prod",
		});

		expect(result.exitCode).toBe(0);
		expect(result.stderr).not.toContain("points at");
		expect(readFileSync(join(root, "direct-url"), "utf-8")).toMatch(
			/^postgres(ql)?:\/\/[^@]*@localhost:\d+\//,
		);
	});

	it("stops with exit 4 when the database applied migrations the checkout lacks", async () => {
		const root = await checkout();
		const migration = join(
			root,
			"packages/prisma/prisma/migrations/20250101000000_squashed",
		);
		mkdirSync(migration, { recursive: true });
		writeFileSync(join(migration, "migration.sql"), "");
		const applied = (migration_name: string): MigrationRow => ({
			migration_name,
			finished_at: "2025-01-01T00:00:00Z",
			rolled_back_at: null,
		});
		const preload = stubMigrationRows(root, [
			applied("20240101000000_init"),
			applied("20240201000000_users"),
		]);

		const result = prisma(root, ["migrate", "deploy"], {}, preload);

		expect(result.exitCode).toBe(PRISMA_SQUASHED_CHAIN_EXIT);
		expect(result.stderr).toContain(
			"applied 2 migrations this checkout no longer has (20240101000000_init, 20240201000000_users): the chain was squashed or rewritten.",
		);
		expect(result.stderr).toContain(
			"Only recreating the database gets past it, and that drops its data: bunx buncargo dev --reset --yes. Ask before running it.",
		);
		// Prisma never ran against the database.
		expect(existsSync(join(root, "runs.during.json"))).toBe(false);
	});

	describe("with Prisma 8 installed", () => {
		/** A Prisma 8 that records its args and answers `--json` for one migration. */
		async function checkoutWith8() {
			const root = await checkout("{}", 8);
			const migration = '{"dirName":"1_init","from":null,"to":"a"}';
			fakeBinary(
				join(root, "packages/prisma/node_modules/.bin"),
				"prisma",
				`echo "$*" >> "${root}/prisma.log"
case "$*" in
  "migration list"*) echo '{"result":{"spaces":[{"spaceId":"app","migrations":[${migration}]}]}}' ;;
  "migration plan"*) echo '{"result":{"path":"migrations/app/2_add_x"}}' ;;
esac
`,
			);
			return root;
		}
		const ran = (root: string) =>
			readFileSync(join(root, "prisma.log"), "utf-8").trim().split("\n");

		it("emits the contract and plans after the newest migration, starting no database", async () => {
			const root = await checkoutWith8();

			const result = prisma(root, ["migration", "new", "add_x"]);

			expect(result.exitCode).toBe(0);
			expect(result.stdout).toBe(
				`${join(root, "packages/prisma/migrations/app/2_add_x")}\n`,
			);
			expect(ran(root)).toEqual([
				"contract emit",
				"migration list --json --no-interactive",
				"migration plan --name add_x --from a --json --no-interactive",
			]);
			expect(existsSync(join(root, "home/.buncargo/runs.json"))).toBe(false);
		});

		it("passes Prisma's own migration commands through", async () => {
			const root = await checkoutWith8();

			expect(prisma(root, ["migration", "status"]).exitCode).toBe(0);
			expect(prisma(root, ["migration", "new", "--name=x"]).exitCode).toBe(0);

			expect(ran(root)).toEqual(["migration status", "migration new --name=x"]);
		});

		it("refuses db update --delete without a terminal unless --yes", async () => {
			const root = await checkoutWith8();
			const drop = ["db", "update", "--delete", "User"];

			const refused = prisma(root, drop);
			expect(refused.exitCode).toBe(1);
			expect(refused.stderr).toContain("Refusing without a terminal");
			expect(existsSync(join(root, "prisma.log"))).toBe(false);

			expect(prisma(root, [...drop, "--yes"]).exitCode).toBe(0);
			expect(ran(root)).toEqual(["db update --delete User --yes"]);
		});

		it("forwards Prisma's own --db <url>, which is no scratch database", async () => {
			const root = await checkoutWith8();
			const url = "postgresql://localhost:1/scratch_x";

			expect(prisma(root, ["db", "verify", "--db", url]).exitCode).toBe(0);
			expect(ran(root)).toEqual([`db verify --db ${url}`]);
			const drop = ["db", "update", "--delete=User", `--db=${url}`];
			expect(prisma(root, drop).stderr).toContain("Refusing");
		});

		it("fails migration check on a base migration it cannot read", async () => {
			const root = await checkoutWith8();
			const theirs = join(root, "packages/prisma/migrations/app/2_theirs");
			mkdirSync(theirs, { recursive: true });
			const git = (...args: string[]) => runSync(["git", "-C", root, ...args]);
			const commit = () => {
				git("add", "packages/prisma/migrations");
				git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x");
			};
			git("init", "-qb", "main");
			writeFileSync(join(theirs, "migration.json"), '{"from":null,"to":"b"}');
			commit();
			const forked = prisma(root, ["migration", "check", "--base=main"]);
			expect(forked.exitCode).toBe(1);
			expect(forked.stderr).toContain("1_init; 2_theirs");

			writeFileSync(join(theirs, "migration.json"), "{}");
			commit();
			const unread = prisma(root, ["migration", "check", "--base=main"]);
			expect(unread.exitCode).toBe(1);
			expect(unread.stderr).toContain("Cannot read 2_theirs/migration.json");
		});

		it("refuses migrate-check's Prisma 7 options rather than ignore them", async () => {
			const root = await checkoutWith8();

			const result = prisma(root, ["migrate-check", "--schema=other.prisma"]);

			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain("prisma.config.ts");
			expect(existsSync(join(root, "prisma.log"))).toBe(false);
		});
	});

	it("names buncargo's migration commands for one Prisma 7 does not have", async () => {
		const result = prisma(await checkout(), ["migration", "plan"]);

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("Unknown prisma migration command: plan");
	});

	describe("migration check", () => {
		function git(root: string, ...args: string[]) {
			const result = Bun.spawnSync(["git", ...args], {
				cwd: root,
				env: {
					...process.env,
					GIT_AUTHOR_NAME: "t",
					GIT_AUTHOR_EMAIL: "t@t",
					GIT_COMMITTER_NAME: "t",
					GIT_COMMITTER_EMAIL: "t@t",
				},
			});
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		}
		function migration(root: string, folder: string) {
			const dir = join(root, "packages/prisma/prisma/migrations", folder);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "migration.sql"), "");
		}
		/** main has two migrations; the branch adds `folder`. */
		async function branchAdding(folder: string) {
			const root = await checkout();
			git(root, "init", "-q", "-b", "main");
			migration(root, "20250101000000_init");
			migration(root, "20250301000000_orders");
			git(root, "add", "-A");
			git(root, "commit", "-qm", "base");
			git(root, "switch", "-qc", "feature");
			migration(root, folder);
			return root;
		}

		it("fails on a migration sorting before the newest on the base branch", async () => {
			const root = await branchAdding("20250201000000_users");

			const result = prisma(root, ["migration", "check"]);

			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain(
				"20250201000000_users sorts before 20250301000000_orders, the newest migration on main",
			);
		});

		it("passes a migration after the newest on the base branch", async () => {
			const root = await branchAdding("20250401000000_users");

			const result = prisma(root, ["migration", "check", "--base=main"]);

			expect(result.exitCode).toBe(0);
		});
	});
});
