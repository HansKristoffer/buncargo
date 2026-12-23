/**
 * `dev.prisma`, present when the config sets `prisma`: Prisma commands
 * against the checkout's development database.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	containerRuntimeForEnv,
	ensureServicesRunning,
} from "../container-runtime";
import { agentAwareProcessEnv } from "../core/child-env";
import { toPortMap } from "../core/ports";
import { shellExitCode } from "../core/process/exec";
import { plural } from "../core/style";
import { getComposeServiceName } from "../planning";
import type {
	AppConfig,
	ComposeDocument,
	DevEnvironment,
	EnvValues,
	PrismaConfig,
	PrismaMigrateCheckOptions,
	PrismaNewMigrationOptions,
	PrismaNewMigrationResult,
	PrismaRunner,
	PrismaRunOptions,
	ResolvedService,
	ServiceConfig,
} from "../types";
import { resolvePrismaConfig } from "./config";
import {
	describeDatabaseUrl,
	foreignDatabaseUrls,
	postgresUrl,
} from "./foreign-urls";
import {
	listMigrationFolders,
	nextMigrationTimestamp,
	PRISMA_SQUASHED_CHAIN_EXIT,
} from "./migration-chain";
import {
	missingAppliedMigrations,
	readMigrationRows,
} from "./migrations-applied";
import { checkMigrations, planMigration, type RunPrisma } from "./prisma8";
import { generatePrismaClient } from "./schema-hash";
import { installedPrismaMajor } from "./version";

/**
 * How `ensureDatabase` waits for the database service: its resolved
 * `healthCheck` (a preset's own, whatever the service is keyed), and an open
 * port for a custom container that declares none.
 */
export function databaseHealthCheck(
	service: ResolvedService,
): ResolvedService["healthCheck"] {
	return service.healthCheck === false && service.preset === undefined
		? "tcp"
		: service.healthCheck;
}

/**
 * What `args` would destroy, when they ask Prisma for a destructive action:
 * `migrate reset`, or `db push` with `--force-reset` or `--accept-data-loss`;
 * on Prisma 8, which has neither, `db update --delete`.
 */
export function destructivePrismaAction(
	args: readonly string[],
	major: number,
): string | undefined {
	const follows = (first: string, second: string) =>
		args.some((arg, index) => arg === first && args[index + 1] === second);

	if (major >= 8) {
		const deletes = args.some(
			(arg) => arg === "--delete" || arg.startsWith("--delete="),
		);
		return follows("db", "update") && deletes
			? "prisma db update --delete drops what it names and the rows in it"
			: undefined;
	}

	if (follows("migrate", "reset")) {
		return "prisma migrate reset drops the database and every row in it";
	}

	const dataLossFlag = args.find(
		(arg) => arg === "--force-reset" || arg === "--accept-data-loss",
	);
	if (follows("db", "push") && dataLossFlag) {
		return `prisma db push ${dataLossFlag} can drop tables and the rows in them`;
	}

	return undefined;
}

/** The user a database URL names, for the clients in the container. */
function userOf(url: URL): string {
	return decodeURIComponent(url.username) || "postgres";
}

const PRISMA8_USAGE = `
Usage: buncargo prisma <command> [args...]

Examples:
  buncargo prisma migration new <name>  # Emit the contract and plan a migration
  buncargo prisma db migrate       # Apply migrations
  buncargo prisma db update        # Change the database to the contract, without a migration
  buncargo prisma studio           # Open Prisma Studio
  buncargo prisma migrate-check    # Fail if migrations and schema differ
  buncargo prisma migration check  # Fail on broken migrations, or a fork with the base branch
  buncargo prisma --db=scratch_<name> <command>  # Against a scratch database
`;

/** The `dev.prisma` runner `createDevEnvironment` attaches. */
export function createPrismaRunner<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
	TEnv extends EnvValues = EnvValues,
>(
	env: DevEnvironment<TServices, TApps, TEnv>,
	config: PrismaConfig<TServices, TApps>,
	/** The config-level Infisical secrets, beneath the computed env. */
	resolveSecrets: (
		computed: Record<string, string>,
	) => Promise<Record<string, string>>,
	/**
	 * Settle the checkout's port block before the database starts outside a
	 * run, as `start()` does: the context's ports until then are an unprobed
	 * preview, and may be another project's container's.
	 */
	allocate: (service: Extract<keyof TServices, string>) => Promise<void>,
	/**
	 * Whether a `withServices` command is running with this service just
	 * started and waited for: `buncargo prisma` inside one. Starting it
	 * again would cost a `compose up` and a readiness wait for nothing.
	 */
	readied: (service: Extract<keyof TServices, string>) => boolean,
	/** The environment's compose file and model, which its database starts from. */
	compose: { ensureComposeFile(): string; composeModel(): ComposeDocument },
): PrismaRunner {
	const resolved = resolvePrismaConfig(config);
	const { cwd, urlEnvVar, urlEnvVars } = resolved;
	// The defaults only exist on configs that actually declare a postgres
	// service; `validateConfig` rejects the rest, including disk-loaded configs
	// whose keys are only known as strings.
	const service = resolved.service as Extract<keyof TServices, string>;
	const prismaDir = join(env.root, cwd);

	// Read when asked, not once: an install may replace it under a long run.
	const prismaMajor = () => installedPrismaMajor(prismaDir) ?? 7;
	/** Prisma 8 puts them beside `prisma.config.ts`. */
	const migrationsDir = () =>
		config.migrations ??
		(prismaMajor() >= 8 ? "migrations" : resolved.migrations);
	/** The foreign URLs already warned about: one command may run Prisma often. */
	const warned = new Set<string>();

	function resolveDatabaseUrl(envVars: Record<string, string>): string {
		const url = envVars[urlEnvVar];
		if (!url) {
			throw new Error(
				`Environment variable ${urlEnvVar} not found. Declare it via the matching service env output (for example service.postgres() -> DATABASE_URL) or set prisma.urlEnvVar to a configured shared env name.`,
			);
		}
		return url;
	}

	function getDatabaseUrl(): string {
		return resolveDatabaseUrl(env.buildEnvVars());
	}

	async function ensureDatabase(): Promise<void> {
		if (readied(service)) return;

		await allocate(service);
		const composeFile = compose.ensureComposeFile();
		const envVars = env.buildEnvVars();
		const configured = env.services[service];
		if (configured.port === undefined) {
			throw new Error(`Prisma service "${service}" is not configured`);
		}

		const database: ResolvedService = {
			...configured,
			healthCheck: databaseHealthCheck(configured),
		};
		await ensureServicesRunning({
			runtime: containerRuntimeForEnv(env),
			root: env.root,
			projectName: env.projectName,
			projectPrefix: env.projectPrefix,
			envVars,
			services: { [service]: database },
			ports: { [service]: toPortMap(env.ports)[service] },
			model: compose.composeModel(),
			composeFile,
			// Its progress would land in the stdout `buncargo prisma` keeps for Prisma.
			verbose: false,
			wait: true,
		});
	}

	/** The variables Prisma runs with, and the database URL they target. */
	async function prismaEnv(extraEnv: Readonly<Record<string, string>>) {
		const envVars: Record<string, string> = env.buildEnvVars();
		const target = extraEnv[urlEnvVar] ?? resolveDatabaseUrl(envVars);
		const setByBuncargo = {
			...envVars,
			...Object.fromEntries(urlEnvVars.map((name) => [name, target])),
			...extraEnv,
		};
		// Only what buncargo did not set itself can point elsewhere.
		const inherited = { ...(await resolveSecrets(envVars)), ...process.env };
		for (const name of Object.keys(setByBuncargo)) delete inherited[name];

		return {
			target,
			foreign: foreignDatabaseUrls(inherited, target),
			// Not `unsetEnv`: Prisma's agent guard reads those variables.
			vars: agentAwareProcessEnv({ ...inherited, ...setByBuncargo }),
		};
	}

	/**
	 * Spawn the Prisma CLI in `prisma.cwd`, with the database URL set. Warns
	 * about inherited URLs to another server, and refuses a destructive
	 * command while one is set: Prisma may read it rather than ours.
	 */
	async function spawnPrisma(
		args: readonly string[],
		options: {
			env?: Readonly<Record<string, string>>;
			captureStdout?: boolean;
		} = {},
	): Promise<{ exitCode: number; stdout: string }> {
		const { vars, foreign, target } = await prismaEnv(options.env ?? {});

		for (const { name, server } of foreign) {
			if (warned.has(name)) continue;
			warned.add(name);
			console.error(
				`⚠️  ${name} points at ${server}, not this checkout's database (${describeDatabaseUrl(target)}). Prisma uses it if prisma.config.ts reads it: unset it, or add it to prisma.urlEnvVar.`,
			);
		}

		const destructive = destructivePrismaAction(args, prismaMajor());
		if (destructive && foreign.length > 0) {
			console.error(
				`❌ ${destructive}. Refusing while ${foreign.map((url) => url.name).join(", ")} point${foreign.length === 1 ? "s" : ""} at another server.`,
			);
			return { exitCode: 1, stdout: "" };
		}

		// stdout is Prisma's alone: `migrate diff --script > migration.sql`.
		const shown = args.map((arg) =>
			postgresUrl(arg) ? describeDatabaseUrl(arg) : arg,
		);
		console.error(`🔄 Running: prisma ${shown.join(" ")}\n`);

		return new Promise((resolve) => {
			const proc = spawn("bunx", ["--no-install", "prisma", ...args], {
				cwd: join(env.root, cwd),
				env: vars,
				stdio: [
					"inherit",
					options.captureStdout ? "pipe" : "inherit",
					"inherit",
				],
			});
			const chunks: Buffer[] = [];
			proc.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));

			proc.on("close", (code, signal) => {
				resolve({
					exitCode: shellExitCode(code, signal),
					stdout: Buffer.concat(chunks).toString("utf8"),
				});
			});

			proc.on("error", (error) => {
				console.error(`❌ Failed to start Prisma CLI: ${error.message}`);
				resolve({ exitCode: 1, stdout: "" });
			});
		});
	}

	/**
	 * Stop before `migrate deploy`, `dev` or `status` meets a database that
	 * applied migrations the checkout no longer has: Prisma's own answer is a
	 * reset prompt, or a deploy that leaves the schema half-known.
	 */
	async function squashedChain(
		args: readonly string[],
		url: string,
	): Promise<boolean> {
		// Prisma 8 keeps its own records, and names such a database itself. One
		// that Prisma 7 made still has the old table, which says nothing now.
		if (prismaMajor() >= 8) return false;

		const [command, action] = args;
		const readsChain =
			command === "migrate" && ["deploy", "dev", "status"].includes(action);
		if (!readsChain) return false;

		const missing = await missingAppliedMigrations(
			url,
			join(env.root, cwd, resolved.migrations),
			readMigrationRows,
		);
		if (!missing?.length) return false;

		const count = plural(missing.length, "migration");
		console.error(
			`❌ ${describeDatabaseUrl(url)} applied ${count} this checkout no longer has (${missing.join(", ")}): the chain was squashed or rewritten.`,
		);
		console.error(
			"   Only recreating the database gets past it, and that drops its data: bunx buncargo dev --reset --yes. Ask before running it.",
		);
		return true;
	}

	async function run(
		args: string[],
		options: PrismaRunOptions = {},
	): Promise<number> {
		if (args.length === 0) {
			if (prismaMajor() >= 8) {
				console.log(PRISMA8_USAGE);
				return 0;
			}
			console.log(`
Usage: bun prisma <command> [args...]

Examples:
  bun prisma migrate dev     # Create new migration
  bun prisma migrate deploy  # Apply migrations
  bun prisma db push         # Push schema changes
  bun prisma studio          # Open Prisma Studio
  bun prisma migrate reset   # Reset database
  bun prisma migrate-check   # Fail if migrations and schema differ
  bun prisma migration new <name>  # Write a migration, no terminal needed
  bun prisma migration check       # Fail on timestamps out of order with the base branch
  bun prisma --db=scratch_<name> <command>  # Against a scratch database
`);
			return 0;
		}

		await allocate(service);
		const target = options.env?.[urlEnvVar] ?? getDatabaseUrl();

		console.error(`
🔧 Prisma CLI
   Project: ${env.projectName}
   Database: ${describeDatabaseUrl(target)}
   ${env.portOffset > 0 ? `(port offset +${env.portOffset})` : ""}
`);

		await ensureDatabase();
		if (await squashedChain(args, target)) return PRISMA_SQUASHED_CHAIN_EXIT;

		return (await spawnPrisma(args, { env: options.env })).exitCode;
	}

	/**
	 * Create `database` beside the dev one, in the container, so no host
	 * `psql` is needed, and only when missing. Returns its URL.
	 */
	async function createServiceDatabase(
		database: string,
		purpose: string,
	): Promise<string> {
		const url = new URL(getDatabaseUrl());
		const created = await execInDatabaseService(
			// Positional parameters rather than interpolation: nothing is re-parsed.
			`psql -U "$1" -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '$2'" | grep -q 1 || createdb -U "$1" "$2"`,
			userOf(url),
			database,
		);
		if (!created) {
			throw new Error(
				`Could not create the database "${database}" in service "${service}". ${purpose} needs a Postgres service with psql and createdb.`,
			);
		}

		url.pathname = `/${database}`;
		return url.toString();
	}

	function execInDatabaseService(
		script: string,
		...params: string[]
	): Promise<boolean> {
		return containerRuntimeForEnv(env).exec({
			projectName: env.projectName,
			serviceName: getComposeServiceName(env.services, service),
			root: env.root,
			timeoutMs: 30_000,
			command: ["sh", "-c", script, "sh", ...params],
		});
	}

	function devDatabaseName(): string {
		return (
			decodeURIComponent(new URL(getDatabaseUrl()).pathname.slice(1)) ||
			"postgres"
		);
	}

	/**
	 * `migrate diff` to `schema` from `migrations`, replayed into `shadowUrl`,
	 * or from nothing without them. Prisma 7 renamed `--to-schema-datamodel` and
	 * dropped `--shadow-database-url`: the shadow URL comes from
	 * prisma.config.ts, which reads it from the environment set here.
	 */
	async function diffToSchema(
		migrations: string | undefined,
		schema: string,
		shadowUrl: string,
		{
			args,
			captureStdout,
		}: { args: readonly string[]; captureStdout: boolean },
	) {
		const modern = prismaMajor() >= 7;
		const from =
			migrations === undefined
				? ["--from-empty"]
				: ["--from-migrations", migrations];
		const to = modern
			? ["--to-schema", schema]
			: ["--to-schema-datamodel", schema];
		const shadow =
			modern || migrations === undefined
				? []
				: ["--shadow-database-url", shadowUrl];

		const result = await spawnPrisma(
			["migrate", "diff", ...from, ...to, ...shadow, "--exit-code", ...args],
			{ env: { SHADOW_DATABASE_URL: shadowUrl }, captureStdout },
		);
		if (result.exitCode === 1 && modern) {
			console.error(
				'   Prisma 7 reads the shadow database from prisma.config.ts: set datasource.shadowDatabaseUrl to env("SHADOW_DATABASE_URL").',
			);
		}
		return result;
	}

	async function migrateCheck(
		options: PrismaMigrateCheckOptions = {},
	): Promise<number> {
		if (prismaMajor() >= 8) return migrateCheckOnPrisma8(options);

		await ensureDatabase();
		// Prisma resets it on every diff, so it must never be the dev database.
		const shadow = `${devDatabaseName()}_shadow`.replace(/[^A-Za-z0-9_]/g, "_");
		const shadowUrl = await createServiceDatabase(shadow, "migrate-check");

		const { exitCode: code } = await diffToSchema(
			options.migrations ?? resolved.migrations,
			options.schema ?? resolved.schema,
			shadowUrl,
			{ args: options.args ?? [], captureStdout: false },
		);

		return reportMigrateCheck(code);
	}

	function reportMigrateCheck(code: number): number {
		if (code === 0) console.error("✅ Migrations match the schema.");
		if (code === 2) {
			console.error(
				"❌ The schema has changes no migration contains. Create one with `bunx buncargo prisma migration new <name>`.",
			);
		}
		return code;
	}

	const runPrisma: RunPrisma = (args, options) => spawnPrisma(args, options);

	/** Prisma 8 has no shadow database: the migrations run on an empty one, dropped after. */
	async function migrateCheckOnPrisma8(
		options: PrismaMigrateCheckOptions,
	): Promise<number> {
		const prisma7Options =
			options.migrations !== undefined ||
			options.schema !== undefined ||
			(options.args ?? []).length > 0;
		if (prisma7Options) {
			throw new Error(
				"migrate-check takes no --migrations, --schema or extra arguments on Prisma 8: it reads both from prisma.config.ts (orm.contract and orm.migrations.dir).",
			);
		}

		await ensureDatabase();
		const scratch = `scratch_migrate_check_${process.pid}`;
		// Left by a killed run whose pid came round again, it would not be empty.
		await dropServiceDatabase(scratch);
		const url = await createServiceDatabase(scratch, "migrate-check");
		try {
			return reportMigrateCheck(await checkMigrations(runPrisma, url));
		} finally {
			await dropServiceDatabase(scratch);
		}
	}

	/** Best effort: one left behind does no harm. */
	async function dropServiceDatabase(database: string): Promise<void> {
		await execInDatabaseService(
			'dropdb -U "$1" --if-exists "$2"',
			userOf(new URL(getDatabaseUrl())),
			database,
		).catch(() => false);
	}

	async function newMigration(
		name: string,
		options: PrismaNewMigrationOptions = {},
	): Promise<PrismaNewMigrationResult> {
		if (!/^[A-Za-z0-9_]{1,200}$/.test(name)) {
			throw new Error(
				`A migration name is letters, digits and _ (Prisma's folder names): got "${name}".`,
			);
		}

		if (prismaMajor() >= 8) {
			// Prisma plans from contract.json, which the schema may be ahead of.
			const emitted = await emitContract();
			if (emitted !== 0) return { status: "failed", exitCode: emitted };
			return planMigration(runPrisma, prismaDir, name, options.empty ?? false);
		}

		await ensureDatabase();
		const dir = join(env.root, cwd, resolved.migrations);
		const existing = await listMigrationFolders(dir);

		// Its own database, so a concurrent migrate-check's shadow is untouched.
		const scratch = `scratch_migration_new_${process.pid}`;
		const shadowUrl = await createServiceDatabase(scratch, "migration new");

		let diff: { exitCode: number; stdout: string };
		try {
			diff = await diffToSchema(
				existing.length > 0 ? resolved.migrations : undefined,
				resolved.schema,
				shadowUrl,
				{ args: ["--script"], captureStdout: true },
			);
		} finally {
			await dropServiceDatabase(scratch);
		}

		if (diff.exitCode !== 0 && diff.exitCode !== 2) {
			return { status: "failed", exitCode: diff.exitCode };
		}
		if (diff.exitCode === 0 && !options.empty) return { status: "unchanged" };

		const folder = join(
			dir,
			`${nextMigrationTimestamp(existing, options.now ?? new Date())}_${name}`,
		);
		await mkdir(folder, { recursive: true });
		const sql = diff.exitCode === 2 ? diff.stdout : "";
		await writeFile(
			join(folder, "migration.sql"),
			sql.trim() === "" ? "-- This is an empty migration.\n" : sql,
		);

		const lock = join(dir, "migration_lock.toml");
		if (!existsSync(lock)) {
			await writeFile(
				lock,
				'# Please do not edit this file manually\n# It should be added in your version-control system (e.g., Git)\nprovider = "postgresql"\n',
			);
		}

		return { status: "created", path: folder };
	}

	/** `prisma.generate`, else `prisma contract emit`, its output on stderr. */
	async function emitContract(): Promise<number> {
		if (config.generate === undefined) {
			const args = ["contract", "emit"];
			const { exitCode, stdout } = await spawnPrisma(args, {
				captureStdout: true,
			});
			if (stdout.trim() !== "") console.error(stdout.trimEnd());
			return exitCode;
		}

		const { exitCode, stdout, stderr } = await env.exec(config.generate, {
			cwd,
			throwOnError: false,
		});
		const output = `${stdout}${stderr}`.trimEnd();
		if (output !== "") console.error(output);
		return exitCode;
	}

	function generate(): Promise<number> {
		const command = prismaMajor() >= 8 ? "contract emit" : "generate";
		return generatePrismaClient(env.root, cwd, resolved.schema, () =>
			env.exec(config.generate ?? `bunx --no-install prisma ${command}`, {
				cwd,
				verbose: true,
				throwOnError: false,
			}),
		);
	}

	return {
		get major() {
			return prismaMajor();
		},
		run,
		runOffline: runPrisma,
		getDatabaseUrl,
		ensureDatabase,
		migrateCheck,
		newMigration,
		cwd,
		get migrations() {
			return migrationsDir();
		},
		schema: resolved.schema,
		service,
		generateCommand: config.generate,
		generate,
	};
}
