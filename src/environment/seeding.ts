import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getErrorMessage, isRecord } from "hanzio";
import { pollUntil, withDeadline } from "../core/deadline";
import type { RunFailureCode, TaggedError } from "../core/errors";
import { toUrlMap, type UrlMap } from "../core/ports";
import { type ExecResult, execAsync } from "../core/process";
import { shellQuote } from "../core/shell-quote";
import { formatDone, formatFail, formatStep, formatWarn } from "../core/style";
import { resolvePrismaConfig } from "../prisma/config";
import { postgresUrl } from "../prisma/foreign-urls";
import { clientUrl, queryPostgres } from "../prisma/postgres-query";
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

/** How long a database may take to say whether a table has rows. */
const CHECK_TABLE_TIMEOUT_MS = 30_000;
/** How long one client waits before the other is asked. */
const CHECK_TABLE_ATTEMPT_MS = 10_000;

/** `checkTable` got no answer, so whether to seed is unknown and nothing is seeded. */
export class SeedCheckError extends Error implements TaggedError {
	readonly _tag = "SeedCheckFailed";
	readonly failureCode: RunFailureCode = "SEED_FAILED";
	readonly hints = [
		"The seed did not run, because the table may already have rows. Check that the database is up and its credentials are right, then start again.",
		"To seed without checking: `buncargo dev --seed`.",
	];

	constructor(tableName: string, service: string, reason: string) {
		super(
			`Could not check whether table "${tableName}" of service "${service}" has rows, so it was not seeded: ${reason}`,
		);
		this.name = "SeedCheckError";
	}
}

/** SQLSTATE undefined_table and invalid_catalog_name: answers, as neither can hold rows. */
const MISSING_STATES = ["42P01", "3D000"];

/** The SQLSTATE Postgres refused a query with; undefined when it never answered. */
function sqlStateOf(error: unknown): string | undefined {
	const code = isRecord(error) ? String(error.errno ?? error.code) : "";
	return /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}

/**
 * Whether `tableName` has at least one row: asked through `Bun.SQL`, then
 * through `psql`, and again while the database is unreachable or starting.
 * Throws the reason when neither gets an answer.
 */
export async function tableHasRows(input: {
	url: string;
	tableName: string;
	exec: (cmd: string, options: ExecOptions) => Promise<ExecResult>;
	signal: AbortSignal;
	timeoutMs: number;
	attemptMs: number;
}): Promise<boolean> {
	const { url, signal, attemptMs } = input;
	const query = `SELECT 1 FROM "${input.tableName.replaceAll('"', '""')}" LIMIT 1`;
	let reason = "";

	const answer = await pollUntil(
		async () => {
			let sqlState: string | undefined;
			try {
				const rows = await queryPostgres(url, query, attemptMs, signal);
				return { hasRows: rows.length > 0 };
			} catch (error) {
				signal.throwIfAborted();
				sqlState = sqlStateOf(error);
				if (sqlState && MISSING_STATES.includes(sqlState)) {
					return { hasRows: false };
				}
				reason = getErrorMessage(error);
			}

			// The URL goes through the environment: a failure can print the command.
			const psql = await input.exec(
				`psql -X -w -v VERBOSITY=verbose -tAc ${shellQuote(query)} "$CHECK_TABLE_URL"`,
				{
					env: { CHECK_TABLE_URL: clientUrl(url) },
					throwOnError: false,
					secrets: false,
					timeoutMs: attemptMs,
				},
			);
			if (psql.exitCode === 0) return { hasRows: psql.stdout.trim() !== "" };
			if (MISSING_STATES.some((state) => psql.stderr.includes(` ${state}: `))) {
				return { hasRows: false };
			}
			reason += `; ${psql.stderr.trim().split("\n")[0]}`;

			// Connection, resource and shutdown/startup states pass; others do not.
			if (sqlState && !/^(08|53|57)/.test(sqlState)) throw new Error(reason);
			return undefined;
		},
		{ timeoutMs: input.timeoutMs, intervalMs: 500, signal },
	);
	if (!answer) throw new Error(reason);
	return answer.hasRows;
}

function createCheckTableHelper(
	urls: UrlMap,
	exec: (cmd: string, options: ExecOptions) => Promise<ExecResult>,
	defaultService: string,
	log: (line: string) => void,
	signal: AbortSignal,
): SeedCheckContext<AnyServices, AnyApps>["checkTable"] {
	return async (tableName: string, service?: string): Promise<boolean> => {
		const serviceName = service ?? defaultService;
		const url = urls[serviceName];
		if (!url) {
			console.warn(
				formatWarn(`Service "${serviceName}" not found for checkTable`),
			);
			return true;
		}
		// Only Postgres can be asked: any other service seeds every time.
		if (!postgresUrl(url)) return true;

		const hasRows = await tableHasRows({
			url,
			tableName,
			exec,
			signal,
			timeoutMs: CHECK_TABLE_TIMEOUT_MS,
			attemptMs: CHECK_TABLE_ATTEMPT_MS,
		}).catch((error: unknown) => {
			signal.throwIfAborted();
			throw new SeedCheckError(tableName, serviceName, getErrorMessage(error));
		});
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
					(cmd, execOptions) => envVars.exec(cmd, { ...execOptions, signal }),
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
		).catch((error: unknown) => {
			// For `buncargo logs seed`, as a failed command's own output is.
			if (!options.signal?.aborted) {
				options.onOutputLine?.(getErrorMessage(error));
			}
			throw error;
		});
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
