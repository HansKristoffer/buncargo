import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { CommandSignalError, shellExitCode } from "../../core/process/exec";
import { isInteractive } from "../../core/prompt";
import { isCI } from "../../core/runtime-flags";
import { plural } from "../../core/style";
import { WATCHDOG_IDLE_TIMEOUT_MS } from "../../core/watchdog-constants";
import { postgresUrl } from "../../prisma/foreign-urls";
import type { AnyDevEnvironment, PrismaRunner } from "../../types";
import {
	BASE_EXITS,
	type CommandSpec,
	defineCommand,
	formatCommandHelp,
	type Parsed,
	parseArgs,
} from "../command-spec";
import { CliError } from "../errors";
import * as log from "../log";
import {
	databaseOverrides,
	SCRATCH_PREFIX,
	withStartedDatabase,
} from "./database";
import { loadEnv } from "./load-env";

const MIGRATION_NEW_SPEC = {
	name: "prisma migration new",
	summary:
		"Write a migration from the schema, after the newest one, and print its path",
	flags: {
		empty: {
			kind: "boolean",
			description: "An empty migration to write by hand",
		},
	},
	args: [
		{ name: "<name>", description: "The migration's name", required: true },
	],
} as const;

const MIGRATION_CHECK_SPEC = {
	name: "prisma migration check",
	summary:
		"Fail when a migration's timestamp collides or sorts before the base branch's newest (Prisma 8: when migrations are broken or fork)",
	flags: {
		base: {
			kind: "string",
			value: "<ref>",
			description: "The branch to compare with (default: origin's default)",
		},
	},
} as const;

const MIGRATE_CHECK_SPEC = {
	name: "prisma migrate-check",
	summary: "Fail when the migrations and the schema differ",
	flags: {
		migrations: {
			kind: "string",
			value: "<dir>",
			description: "The migrations directory (not on Prisma 8)",
		},
		schema: {
			kind: "string",
			value: "<path>",
			description: "The schema file (not on Prisma 8)",
		},
	},
	passthrough: "Arguments for prisma migrate diff (not on Prisma 8)",
} as const;

type Request =
	| { kind: "prisma"; args: string[] }
	/** `migration <args>` that is not buncargo's: Prisma 8 has more of them. */
	| { kind: "prisma 8"; args: string[] }
	| { kind: "migration new"; name: string; empty: boolean }
	| { kind: "migration check"; base: string | undefined }
	| {
			kind: "migrate-check";
			migrations: string | undefined;
			schema: string | undefined;
			args: string[];
	  };

/** A buncargo subcommand's argv, or `undefined` after printing its help. */
function subcommandArgs<const S extends Parameters<typeof parseArgs>[0]>(
	spec: S,
	argv: readonly string[],
): Parsed<S> | undefined {
	const parsed = parseArgs(spec, argv);
	if (!parsed.help) return parsed;
	console.log(formatCommandHelp({ spec, exits: BASE_EXITS }));
	return undefined;
}

/**
 * What `prisma <args>` asks for, parsed before the config loads so a typo is
 * not answered with a config error. `undefined` once a subcommand's help is
 * printed.
 */
function prismaRequest(args: readonly string[]): Request | undefined {
	const [first, second, ...rest] = args;

	if (first === "migrate-check") {
		const parsed = subcommandArgs(MIGRATE_CHECK_SPEC, args.slice(1));
		return (
			parsed && {
				kind: "migrate-check",
				migrations: parsed.values.migrations,
				schema: parsed.values.schema,
				args: [...parsed.passthrough],
			}
		);
	}

	if (first !== "migration") return { kind: "prisma", args: [...args] };

	// Prisma 8's own `migration new` takes its name as a flag.
	const isPrismaNew = rest.some((arg) => /^--(name|from)(=|$)/.test(arg));
	if (second === "new" && !isPrismaNew) {
		const parsed = subcommandArgs(MIGRATION_NEW_SPEC, rest);
		return (
			parsed && {
				kind: "migration new",
				name: parsed.positionals[0],
				empty: parsed.values.empty,
			}
		);
	}

	if (second === "check") {
		const parsed = subcommandArgs(MIGRATION_CHECK_SPEC, rest);
		return parsed && { kind: "migration check", base: parsed.values.base };
	}

	return { kind: "prisma 8", args: [...args] };
}

/** `prisma migration <args>` on Prisma 7, which has no such command. */
function unknownMigrationCommand([, second]: readonly string[]): CliError {
	const isOwn = second === undefined || second === "new";
	return new CliError(
		isOwn
			? "prisma migration needs new <name> or check."
			: `Unknown prisma migration command: ${second}`,
		[
			"Usage: buncargo prisma migration new <name> [--empty]",
			"       buncargo prisma migration check [--base=<ref>]",
		],
	);
}

const PRISMA_SPEC = {
	name: "prisma",
	usage: "prisma <args>",
	summary: "Run Prisma CLI with correct DATABASE_URL",
	flags: {
		yes: {
			kind: "boolean",
			description:
				"Run a destructive action (migrate reset, db push --force-reset; Prisma 8: db update --delete) without a terminal",
		},
		db: {
			kind: "string",
			value: "<name>",
			description:
				"Point Prisma at another database of this checkout's Postgres, e.g. scratch_<name> (Prisma 8 also takes its own --db <url>)",
		},
	},
	forwardUnknown: true,
	notes: [
		{ command: "<args>", description: "Prisma's own arguments, unchanged" },
		{
			command: "migration new <name>",
			description: MIGRATION_NEW_SPEC.summary,
		},
		{ command: "migration check", description: MIGRATION_CHECK_SPEC.summary },
		{ command: "migrate-check", description: MIGRATE_CHECK_SPEC.summary },
	],
	examples: [
		{
			command: "bunx buncargo prisma studio",
			description: "Open Prisma Studio",
		},
		{
			command: "bunx buncargo prisma migration new add_users",
			description: "Write a migration without a terminal",
		},
	],
} as const satisfies CommandSpec;

export const prismaCommand = defineCommand({
	spec: PRISMA_SPEC,
	exits: {
		...BASE_EXITS,
		1: "Prisma failed, a check failed, or bad arguments; Prisma's own code otherwise",
		4: "the database applied migrations this branch lacks (a squashed chain); on Prisma 8, its own drift code",
	},
	// Exits as soon as Prisma does: the claimed database is released by then,
	// and nothing else of this process is left to finish.
	run: async (parsed) => process.exit(await runPrisma(parsed)),
});

async function runPrisma({
	values,
	positionals,
}: Parsed<typeof PRISMA_SPEC>): Promise<number> {
	const request = prismaRequest(positionals);
	if (!request) return 0;

	if (request.kind.startsWith("migration") && values.db !== undefined) {
		throw new CliError("--db cannot be combined with prisma migration.");
	}

	const args =
		request.kind === "prisma" || request.kind === "prisma 8"
			? request.args
			: [];
	const env = await loadEnv();

	if (!env.prisma) {
		throw new CliError("Prisma is not configured in your dev config.", [
			"Add prisma to your config:",
			"",
			"export default defineDevConfig({",
			"  ...",
			"  prisma: { cwd: 'packages/prisma' }",
			"})",
		]);
	}

	const { prisma } = env;
	if (request.kind === "prisma 8" && prisma.major < 8) {
		throw unknownMigrationCommand(args);
	}

	const { destructivePrismaAction } = await import("../../prisma");
	const destructive = destructivePrismaAction(args, prisma.major);
	// As `dev --reset` does: an agent "fixing" a migration with `migrate reset`
	// wipes the developer's database. A CI or scratch database is disposable.
	const isDisposable = isCI() || values.db?.startsWith(SCRATCH_PREFIX);
	if (destructive && !values.yes && !isDisposable && !isInteractive()) {
		throw new CliError(`${destructive}. Refusing without a terminal.`, [
			`Pass --yes if that is really what you want: buncargo prisma ${args.join(" ")} --yes`,
		]);
	}

	if (request.kind === "prisma" && args.length === 0) return prisma.run(args);
	if (request.kind === "migration check") {
		return prisma.major >= 8
			? checkPrisma8Migrations(env.root, prisma, request.base)
			: checkMigrationChain(env.root, prisma, request.base);
	}
	// It plans from the files alone.
	if (request.kind === "migration new" && prisma.major >= 8) {
		return createMigration(prisma, request.name, request.empty);
	}

	return withClaimedDatabase(env, prisma.service, async () => {
		if (request.kind === "migrate-check") {
			return prisma.migrateCheck({
				migrations: request.migrations,
				schema: request.schema,
				args: request.args,
			});
		}
		if (request.kind === "migration new") {
			return createMigration(prisma, request.name, request.empty);
		}
		// Prisma 8 has a `--yes` of its own, and a `--db <url>`.
		const isPrisma8 = prisma.major >= 8;
		const forwarded = isPrisma8 && values.yes ? [...args, "--yes"] : args;
		if (values.db === undefined) return prisma.run(forwarded);
		if (isPrisma8 && postgresUrl(values.db)) {
			return prisma.run([...forwarded, "--db", values.db]);
		}

		const overrides = await databaseOverrides(env, undefined, values.db);
		return prisma.run(forwarded, { env: overrides });
	});
}

/** Print the new migration's path, alone on stdout. */
async function createMigration(
	prisma: PrismaRunner,
	name: string,
	empty: boolean,
): Promise<number> {
	const result = await prisma.newMigration(name, { empty });
	if (result.status === "failed") return result.exitCode;
	if (result.status === "unchanged") {
		console.error(
			"❌ The schema has nothing the migrations lack, so no migration was written. Pass --empty for one you write by hand.",
		);
		return 1;
	}
	console.error("✅ Wrote the migration:");
	log.line(result.path);
	return 0;
}

/**
 * Fail when two migrations share a timestamp, or one the base branch lacks
 * sorts before the base's newest: parallel branches produce both, and a
 * database at the base's tip would skip or misorder them.
 */
async function checkMigrationChain(
	root: string,
	prisma: PrismaRunner,
	requestedBase: string | undefined,
): Promise<number> {
	const {
		listMigrationFolders,
		migrationChainProblems,
		migrationFoldersAtRef,
	} = await import("../../prisma");
	const dir = join(root, prisma.cwd, prisma.migrations);
	const local = await listMigrationFolders(dir);
	if (local.length === 0) {
		console.error(`✅ No migrations in ${relative(root, dir)}.`);
		return 0;
	}

	const base = await baseRef(dir, requestedBase);
	const onBase = migrationFoldersAtRef(dir, base);
	if (onBase === undefined) throw unreadableRef(base);

	const problems = migrationChainProblems(local, onBase, base);
	if (problems.length === 0) {
		console.error(
			`✅ ${plural(local.length, "migration")} in order with ${base}.`,
		);
		return 0;
	}

	for (const problem of problems) console.error(`❌ ${problem}`);
	console.error(
		"   Rename the folder with a timestamp after the newest on the base branch (prisma migration new picks one).",
	);
	return 1;
}

/** The branch to compare the migrations in `dir` with. */
async function baseRef(
	dir: string,
	requested: string | undefined,
): Promise<string> {
	const { defaultBaseRef } = await import("../../core/git");
	const base = requested ?? defaultBaseRef(dir);
	if (base !== undefined) return base;

	throw new CliError("Found no base branch to compare the migrations with.", [
		"Name one: buncargo prisma migration check --base=<ref>",
	]);
}

function unreadableRef(base: string): CliError {
	return new CliError(`git cannot read ${base}.`, [
		"Fetch it, or name another: buncargo prisma migration check --base=<ref>",
	]);
}

/**
 * Prisma 8 orders migrations by the contracts they lead from and to, not by
 * timestamp: fail when one is broken, or when this branch's and the base's
 * end at different contracts, which no `db migrate` gets past once merged.
 */
async function checkPrisma8Migrations(
	root: string,
	prisma: PrismaRunner,
	requestedBase: string | undefined,
): Promise<number> {
	const { checkMigrationGraph, MIGRATION_FORK_FIX, migrationEdgesAtRef } =
		await import("../../prisma");
	const prismaDir = join(root, prisma.cwd);
	const appDir = join(prismaDir, prisma.migrations, "app");
	const hasFolder = existsSync(appDir);
	const base = await baseRef(prismaDir, requestedBase);

	const { count, exitCode, problem } = await checkMigrationGraph(
		(args, options) => prisma.runOffline(args, options),
		(local) => {
			if (local.length > 0 && !hasFolder) {
				throw new CliError(
					`Prisma has migrations, but ${relative(root, appDir)} does not exist.`,
					[
						"Set prisma.migrations in dev.config.ts to orm.migrations.dir of prisma.config.ts.",
					],
				);
			}
			if (!hasFolder) return [];

			const known = new Set(local.map(({ dirName }) => dirName));
			const onBase = migrationEdgesAtRef(appDir, base, known);
			if (onBase === undefined) throw unreadableRef(base);
			return onBase;
		},
	);
	if (problem) {
		console.error(`❌ ${problem}\n   ${MIGRATION_FORK_FIX}`);
	} else if (exitCode === 0) {
		console.error(`✅ ${plural(count, "migration")} in line with ${base}.`);
	}
	return exitCode;
}

/**
 * Run `use` with the database claimed and started, as `buncargo run` does for
 * a task's services: the claim comes before the container, so `ls`, `stop`
 * and BuncargoBar see the run and the sweep leaves the database up while
 * `prisma studio` uses it. Released on the way out, Ctrl-C included, into the
 * hold a `dev` run gets. The terminal's Ctrl-C reaches Prisma itself; this
 * process only has to live long enough to release.
 */
async function withClaimedDatabase(
	env: AnyDevEnvironment,
	service: string,
	use: () => Promise<number>,
): Promise<number> {
	const claim = { defaultIdleTimeoutMs: WATCHDOG_IDLE_TIMEOUT_MS };
	try {
		return await withStartedDatabase(env, service, claim, use);
	} catch (error) {
		if (error instanceof CommandSignalError) {
			return shellExitCode(null, error.signal);
		}
		throw error;
	}
}
