import type { AppConfig, SecretsScopeInput } from "./app";
import type { ConfigEnvVarNames } from "./computed";
import type { DevEnvironment } from "./environment";
import type { ExecResult, HookContext } from "./hooks";
import type { ServiceConfig } from "./service";

/** Prisma settings (`prisma`). */
export interface PrismaConfig<
	TServices extends Record<string, ServiceConfig> = Record<
		string,
		ServiceConfig
	>,
	TApps extends Record<string, AppConfig> = Record<string, AppConfig>,
> {
	/** Working directory where prisma schema lives (relative to monorepo root). Default: 'packages/prisma' */
	cwd?: string;
	/**
	 * Migration directory relative to prisma.cwd. Default: prisma/migrations, or
	 * `migrations` with Prisma 8, where it must be `orm.migrations.dir`.
	 */
	migrations?: string;
	/**
	 * Schema file or folder relative to prisma.cwd, for `migrate-check` and
	 * `prisma migration new`. Default: prisma/schema.prisma. With Prisma 8 both
	 * read `orm.contract` from prisma.config.ts instead.
	 */
	schema?: string;
	/** Configured service key for the database. Default: 'postgres' */
	service?: Extract<keyof TServices, string>;
	/**
	 * Environment variable name for the database URL. Default: 'DATABASE_URL'
	 *
	 * A list sets every name to the checkout's URL, for a `prisma.config.ts`
	 * that also reads a direct URL (`["DATABASE_URL", "DATABASE_URL_DIRECT"]`).
	 * The first is the one buncargo reads the URL from; the rest need not be
	 * declared.
	 *
	 * Deliberately not keyed on the `env` overlay: that would make `DevConfig`
	 * invariant in its overlay type, so a narrowly typed config could no longer
	 * be handed to anything expecting the widened one.
	 */
	urlEnvVar?:
		| ConfigEnvVarNames<TServices, TApps>
		| readonly [ConfigEnvVarNames<TServices, TApps>, ...string[]];
	/**
	 * Command to run after migrations (e.g. Prisma 7 `prisma generate --sql`).
	 * Skipped when unset. A Prisma 8 project commits what `prisma contract
	 * emit` writes, so it needs none, unless a script of its own wraps the
	 * emit: `prisma migration new` runs this first.
	 */
	generate?: string;
	/**
	 * Whether generation is needed. `"schema-hash"` runs it only when the
	 * `.prisma` files changed since the last generate buncargo ran; a function
	 * returns true to run it. Unset always runs generate.
	 */
	generateCheck?:
		| "schema-hash"
		| ((ctx: HookContext<TServices, TApps>) => boolean | Promise<boolean>);
}

/** `env.prisma`, when `prisma` is configured. */
export interface PrismaRunner {
	/** The major version of Prisma installed for `prisma.cwd`; 7 when none is. */
	readonly major: number;
	/**
	 * Run a prisma command with the correct environment. Returns exit code:
	 * Prisma's, 1 when a destructive command is refused because a variable
	 * points at another database server, or 4 when `migrate deploy`, `dev` or
	 * `status` would meet a database that applied migrations the checkout no
	 * longer has (a squashed chain: only a reset of the data gets past it).
	 * With Prisma 8, 4 is Prisma's own: drift, or a broken migration.
	 */
	run(args: string[], options?: PrismaRunOptions): Promise<number>;
	/**
	 * Run a Prisma command that needs no database (Prisma 8's `migration
	 * list`, `contract emit`) without starting one.
	 */
	runOffline(
		args: readonly string[],
		options: { captureStdout: boolean },
	): Promise<{ exitCode: number; stdout: string }>;
	/** Get the database URL from the dev environment */
	getDatabaseUrl(): string;
	/** Ensure the database container is running and healthy */
	ensureDatabase(): Promise<void>;
	/**
	 * Fail when the migrations do not produce the schema: `prisma migrate diff
	 * --from-migrations … --to-schema … --exit-code`, against a shadow database
	 * created in the configured Postgres service. Returns Prisma's exit code:
	 * 0 in sync, 2 drifted, 1 error. Prisma 8 has no `migrate diff`: there the
	 * migrations are applied to an empty database created for it, and `prisma
	 * db verify --strict` compares, with the same exit codes.
	 */
	migrateCheck(options?: PrismaMigrateCheckOptions): Promise<number>;
	/**
	 * Write a migration with what the schema has and the migrations lack, by
	 * `prisma migrate diff` against a database created for it and dropped
	 * after. Needs no terminal, unlike `migrate dev --create-only`. With
	 * Prisma 8: emits the contract, then `prisma migration plan` from where the
	 * migrations on disk end; no database.
	 */
	newMigration(
		name: string,
		options?: PrismaNewMigrationOptions,
	): Promise<PrismaNewMigrationResult>;
	/** `prisma.cwd`, relative to the root. */
	readonly cwd: string;
	/** `prisma.migrations`, relative to {@link cwd}. */
	readonly migrations: string;
	/** `prisma.schema`, relative to {@link cwd}. */
	readonly schema: string;
	/** `prisma.service`: the database's service key. */
	readonly service: string;
	/** `prisma.generate`, when configured. */
	readonly generateCommand?: string;
	/** Run `prisma.generate` (or `prisma generate`; Prisma 8: `prisma contract emit`) and record the schema it saw. */
	generate(): Promise<number>;
}

/**
 * Options for {@link PrismaRunner.migrateCheck}; paths relative to
 * `prisma.cwd`. Rejected with Prisma 8, which reads them from prisma.config.ts.
 */
export interface PrismaMigrateCheckOptions {
	/** Default: prisma.migrations, then `prisma/migrations` */
	migrations?: string;
	/** Schema file or folder. Default: `prisma/schema.prisma` */
	schema?: string;
	/** Extra arguments appended to `prisma migrate diff`. */
	args?: readonly string[];
}

/** Options for {@link PrismaRunner.run}. */
export interface PrismaRunOptions {
	/**
	 * Variables over the database's, last: `buncargo prisma --db` points the
	 * database URLs at another database of the same server with them.
	 */
	env?: Readonly<Record<string, string>>;
}

/** Options for {@link PrismaRunner.newMigration}. */
export interface PrismaNewMigrationOptions {
	/**
	 * Write an empty `migration.sql` when the schema has nothing new. With
	 * Prisma 8, scaffold a `migration.ts` to write by hand (`prisma migration
	 * new`), whether or not it has.
	 */
	empty?: boolean;
	/** When the migration is created, for its folder's timestamp. Default: now. Prisma 8 names it itself. */
	now?: Date;
}

/** What {@link PrismaRunner.newMigration} did. */
export type PrismaNewMigrationResult =
	| { status: "created"; path: string }
	| { status: "unchanged" }
	| { status: "failed"; exitCode: number };

/** A migration command, run once the containers are ready. */
export interface MigrationConfig<
	TServices extends Record<string, ServiceConfig> = Record<
		string,
		ServiceConfig
	>,
	TApps extends Record<string, AppConfig> = Record<string, AppConfig>,
> {
	/** Run only when all prerequisites are selected. Unset runs with any selected service. */
	requiredServices?: readonly string[];
	/** Display name for the migration (e.g., 'prisma', 'clickhouse') */
	name: string;
	/** Command to run the migration */
	command: string;
	/** Working directory (absolute, or relative to monorepo root). */
	cwd?: string;
	/** Infisical scope (or layered scopes) for this command. Default: the config-level `secrets`. `false`: none. */
	secrets?: SecretsScopeInput | false;
	/**
	 * Whether this migration needs to run: `true` runs `command`, `false` skips
	 * it. Unset always runs `command` (or uses the built-in Prisma skip check).
	 */
	// Method syntax keeps concrete `MigrationConfig<S, A>` assignable to the
	// widened default under `strictFunctionTypes`.
	check?(ctx: HookContext<TServices, TApps>): boolean | Promise<boolean>;
}

/** Helpers `seed.check` receives. */
export interface SeedCheckHelpers<
	TServices extends Record<string, ServiceConfig>,
> {
	/**
	 * Whether a database table has 0 rows (needs seeding). Throws, which fails
	 * the seed, when Postgres gives no answer.
	 *
	 * @param tableName - The table name to check (e.g., 'User')
	 * @param service - The database service name. Default: prisma.service or 'postgres'
	 *
	 * @example
	 * ```typescript
	 * seed: {
	 *   command: 'bun run run:seeder',
	 *   check: ({ checkTable }) => checkTable('User')
	 * }
	 * ```
	 */
	// Method syntax, not a function-typed property: under `strictFunctionTypes`
	// a property would make this invariant in `TServices`, and a `check` inside
	// a conditional spread is typed against the widened default before
	// `TServices` is inferred. Bivariant parameters keep the two assignable.
	checkTable(tableName: string, service?: keyof TServices): Promise<boolean>;
}

/** What `seed.check` receives. */
export type SeedCheckContext<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
> = HookContext<TServices, TApps> & SeedCheckHelpers<TServices>;

/** Database seeding (`seed`). */
export interface SeedConfig<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
	TAddedServices extends string = never,
	TAddedApps extends string = never,
> {
	requiredServices?: readonly (
		Extract<keyof TServices, string> | TAddedServices
	)[];
	/**
	 * Apps that must be ready before `seed.check` and `seed.command` run
	 * (e.g. `["firebase"]` for an app-hosted emulator suite). When set,
	 * remaining apps wait for the seed unless `beforeApps` is `false`.
	 */
	afterApps?: readonly (Extract<keyof TApps, string> | TAddedApps)[];
	/**
	 * Seed before apps (or before remaining apps when `afterApps` is set).
	 * Default true; false overlaps apps unless a selected service needs afterPreparation.
	 */
	beforeApps?: boolean;
	/** Command to run the seeder */
	command: string;
	/** Working directory (absolute, or relative to monorepo root). */
	cwd?: string;
	/** Infisical scope (or layered scopes) for the seeder. Default: the config-level `secrets`. `false`: none. */
	secrets?: SecretsScopeInput | false;
	/**
	 * Whether seeding is needed: true runs `command`, false skips it. Unset:
	 * seeding always runs. Receives the hook context plus helpers like
	 * `checkTable`.
	 *
	 * @example
	 * ```typescript
	 * seed: {
	 *   command: 'bun run run:seeder',
	 *   check: ({ checkTable }) => checkTable('User')
	 * }
	 * ```
	 */
	check?: (ctx: SeedCheckContext<TServices, TApps>) => Promise<boolean>;
	/**
	 * After a Bun seed module finishes, exit the seed process even if sockets or
	 * pools are still open. Default: true when `command` is a Bun script path.
	 */
	forceExit?: boolean;
}

/** Options for {@link DevEnvironment.runSeed}. */
export interface SeedRunOptions {
	/** Prefix seed output when running alongside app logs. */
	prefixOutput?: boolean;
	/**
	 * Each line the seed command prints, instead of the terminal. The CLI feeds
	 * it to the run's output, so the seed reaches the TUI and the run's logs.
	 */
	onOutputLine?: (line: string) => void;
	signal?: AbortSignal;
	verbose?: boolean;
	productionBuild?: boolean;
	/** Skip `seed.check`: the caller asked for a seed explicitly. */
	force?: boolean;
}

/**
 * What a seed run (`start()` or {@link DevEnvironment.runSeed}) did.
 *
 * `not-configured` means no `seed` block exists; `not-needed` means
 * `seed.check` returned false.
 */
export type SeedOutcome =
	| { status: "not-configured" }
	| { status: "not-needed" }
	| { status: "succeeded"; result: ExecResult }
	| {
			status: "failed";
			result: ExecResult;
			/** The seed command, as configured. */
			command: string;
			/**
			 * Its last lines of output, in the order printed. Empty when it wrote
			 * straight to a terminal, where they are already on screen.
			 */
			tail: string[];
	  };
