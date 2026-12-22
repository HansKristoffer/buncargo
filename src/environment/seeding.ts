import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isRecord } from "hanzio";
import { withDeadline, withSignal } from "../core/deadline";
import { toUrlMap, type UrlMap } from "../core/ports";
import { type ExecResult, execAsync } from "../core/process";
import { formatDone, formatFail, formatStep, formatWarn } from "../core/style";
import { resolvePrismaConfig } from "../prisma/config";
import type {
	ExecOptions,
	SeedCheckContext,
	SeedOutcome,
	SeedRunOptions,
} from "../types";
import type {
	AnyApps,
	AnyServices,
	DevEnvContext,
	StartSelection,
} from "./context";
import type { DevEnvVarsApi } from "./env-vars";

const BUN_SCRIPT_COMMAND =
	/^bun\s+(?:run\s+)?((?:\.\.?\/)?[\w./-]+\.(?:ts|js|mts|cts|tsx|jsx))$/;

export function resolveBunSeedSpecifier(command: string): string | undefined {
	return command.trim().match(BUN_SCRIPT_COMMAND)?.[1];
}

/** How many of a failed seed's last lines it reports. */
const SEED_TAIL_LINES = 20;

function lastLines(text: string): string[] {
	return text
		.split("\n")
		.filter((line) => line.trim() !== "")
		.slice(-SEED_TAIL_LINES);
}

/** How long the seed command, and its `seed.check`, may run before the seed fails. */
const SEED_TIMEOUT_MS = 600_000;

/**
 * What runs the seed. A seed module that leaves a handle open would never exit
 * on its own, so a Bun script runs through a wrapper that exits once the
 * module has settled, unless `forceExit` is false.
 */
function seedInvocation(
	root: string,
	seed: { command: string; cwd?: string; forceExit?: boolean },
): string | string[] {
	const specifier = resolveBunSeedSpecifier(seed.command);
	if (!specifier || seed.forceExit === false) return seed.command;

	const script = resolve(root, seed.cwd ?? ".", specifier);
	const href = JSON.stringify(pathToFileURL(script).href);
	const wrapped = `await import(${href}); process.exit(process.exitCode ?? 0)`;
	return [process.execPath, "--eval", wrapped];
}

function isPostgresUrl(value: string): boolean {
	const protocol = URL.parse(value)?.protocol;
	return protocol === "postgres:" || protocol === "postgresql:";
}

const CHECK_TABLE_SQL_TIMEOUT_MS = 2000;

/**
 * Probe whether `tableName` has at least one row via native `Bun.SQL`,
 * avoiding a `psql` subprocess and full-table `COUNT(*)`. Returns `undefined`
 * when `Bun.SQL` cannot connect so callers can fall back to `exec`.
 */
async function tableHasRowsViaSql(
	url: string,
	tableName: string,
	signal: AbortSignal,
): Promise<boolean | undefined> {
	if (!isPostgresUrl(url)) return undefined;
	signal.throwIfAborted();

	const escaped = tableName.replaceAll('"', '""');
	try {
		return await withDeadline(
			async (querySignal) => {
				// Node consumers can import the library without loading this Bun-only shortcut.
				const { SQL } = await import("bun");
				querySignal.throwIfAborted();
				const sql = new SQL(url, { max: 1, connectionTimeout: 2 });
				const query = sql
					.unsafe(`SELECT 1 FROM "${escaped}" LIMIT 1`)
					.execute();
				const cancel = () => query.cancel();
				querySignal.addEventListener("abort", cancel, { once: true });
				try {
					const rows = await withSignal(query, querySignal);
					return Array.isArray(rows) && rows.length > 0;
				} finally {
					querySignal.removeEventListener("abort", cancel);
					await sql.close({ timeout: 0 }).catch(() => {});
				}
			},
			CHECK_TABLE_SQL_TIMEOUT_MS,
			signal,
		);
	} catch (error) {
		if (signal.aborted) throw error;
		// SQLSTATE 42P01 = undefined_table: answered cleanly by Postgres, needs seed.
		const code = isRecord(error) ? String(error.errno ?? error.code ?? "") : "";
		return code === "42P01" ? false : undefined;
	}
}

function createCheckTableHelper(
	urls: UrlMap,
	exec: (cmd: string, options: ExecOptions) => Promise<ExecResult>,
	defaultService: string,
	log: (line: string) => void,
	signal: AbortSignal,
): SeedCheckContext<AnyServices, AnyApps>["checkTable"] {
	/** The `psql` way, for when `Bun.SQL` cannot connect. */
	async function tableHasRowsViaPsql(url: string, tableName: string) {
		const escaped = tableName.replaceAll('"', '""');
		const { exitCode, stdout } = await exec(
			`psql "${url}" -tAc 'SELECT 1 FROM "${escaped}" LIMIT 1'`,
			{ throwOnError: false, secrets: false },
		);
		return exitCode === 0 && stdout.trim() !== "";
	}

	return async (tableName: string, service?: string): Promise<boolean> => {
		const serviceName = service ?? defaultService;
		const serviceUrl = urls[serviceName];
		if (!serviceUrl) {
			console.warn(
				formatWarn(`Service "${serviceName}" not found for checkTable`),
			);
			return true;
		}

		const hasRows =
			(await tableHasRowsViaSql(serviceUrl, tableName, signal)) ??
			(await tableHasRowsViaPsql(serviceUrl, tableName));
		if (hasRows) {
			log(formatStep(`📊 Table "${tableName}" already has rows`));
		}
		return !hasRows;
	};
}

/** What seeding reads of its environment. */
export type SeedContext = Pick<DevEnvContext, "root" | "urls" | "output"> & {
	readonly config: Pick<
		DevEnvContext["config"],
		"seed" | "prisma" | "unsetEnv"
	>;
};

/**
 * The single seed path, used by both `start()` and `buncargo dev --seed`:
 * consult `seed.check`, then run `seed.command`.
 *
 * Returns the outcome instead of throwing or exiting so each caller decides
 * how a failed seed should affect it.
 */
export async function runSeedIfNeeded(
	ctx: SeedContext,
	envVars: DevEnvVarsApi,
	options: SeedRunOptions = {},
	selection?: StartSelection,
): Promise<SeedOutcome> {
	const seed = ctx.config.seed;
	if (!seed) {
		return { status: "not-configured" };
	}

	const { verbose = true, productionBuild = false, force = false } = options;

	const seedCheck = seed.check;
	if (seedCheck && !force) {
		const shouldSeed = await withDeadline(
			async (signal) => {
				const checkTable = createCheckTableHelper(
					toUrlMap(ctx.urls),
					(cmd, execOptions) =>
						envVars.exec(cmd, {
							...execOptions,
							signal,
							timeoutMs: SEED_TIMEOUT_MS,
						}),
					resolvePrismaConfig(ctx.config.prisma).service,
					ctx.output.log,
					signal,
				);
				// Added to the context, which is this check's own: copying it would
				// evaluate its lazy `env` and `extraPorts`.
				const context = envVars.getHookContext(signal, selection);
				return seedCheck(Object.assign(context, { checkTable }));
			},
			SEED_TIMEOUT_MS,
			options.signal,
		);
		if (!shouldSeed) {
			if (verbose) {
				ctx.output.log(
					formatDone("Database already has data, skipping seeders"),
				);
			}
			return { status: "not-needed" };
		}
	}

	if (verbose) ctx.output.log(formatStep("🌱 Running seeders..."));

	const computed: Record<string, string> =
		envVars.buildEnvVars(productionBuild);
	const secrets = await envVars.resolveSecrets(seed.secrets, {
		signal: options.signal,
		computed,
	});
	// The last lines, in order, for a failure to show at the end. Read line by
	// line unless they go straight to a terminal, where they stay visible and
	// keep their colours and redraws.
	const tail: string[] = [];
	const keep = (line: string) => {
		tail.push(line);
		if (tail.length > SEED_TAIL_LINES) tail.shift();
	};

	const toTerminal =
		verbose &&
		!options.prefixOutput &&
		ctx.output.commandLine === undefined &&
		process.stdout.isTTY === true;
	const printLine =
		verbose && !options.prefixOutput && !toTerminal
			? (ctx.output.commandLine ?? ctx.output.log)
			: undefined;
	const sink = options.onOutputLine ?? printLine;
	const onOutputLine =
		sink &&
		((line: string) => {
			sink(line);
			keep(line);
		});

	const result = await execAsync(
		seedInvocation(ctx.root, seed),
		ctx.root,
		// Secrets beneath the computed env, as for every other process.
		{ ...secrets, ...computed },
		{
			cwd: seed.cwd,
			verbose,
			outputPrefix: options.prefixOutput ? "seed" : undefined,
			onOutputLine,
			throwOnError: false,
			signal: options.signal,
			timeoutMs: SEED_TIMEOUT_MS,
			unsetEnv: ctx.config.unsetEnv,
		},
	);

	// Stopped, not failed: its exit code is the kill's (a restart of an app it
	// needs, or the run's end).
	options.signal?.throwIfAborted();

	if (result.exitCode !== 0) {
		const failedLine = formatFail("Seeding failed");
		if (options.onOutputLine) ctx.output.log(failedLine);
		else console.error(failedLine);

		// Already shown when its output was streamed.
		const streamed =
			verbose && (options.prefixOutput || onOutputLine !== undefined);
		if (!streamed) console.error(result.stderr);

		// Prefixed or quiet output was collected whole rather than line by line.
		if (tail.length === 0) {
			tail.push(...lastLines(`${result.stdout}${result.stderr}`));
		}

		return { status: "failed", result, command: seed.command, tail };
	}

	if (verbose) ctx.output.log(formatDone("Seeding complete"));
	return { status: "succeeded", result };
}
