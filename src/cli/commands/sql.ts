import { resolve } from "node:path";
import { getErrorMessage, typedSwitch } from "hanzio";
import { containerRuntimeForEnv } from "../../container-runtime";
import { isInteractive } from "../../core/prompt";
import { postgresCredentials } from "../../core/service-identity";
import { splitCommandLine } from "../../core/shell-quote";
import { loadDevEnv } from "../../loader";
import type {
	AnyDevEnvironment,
	DockerPresetName,
	ResolvedService,
	ServiceCredentials,
} from "../../types";
import {
	BASE_EXITS,
	type CommandSpec,
	defineCommand,
	type Parsed,
} from "../command-spec";
import { argumentsError, CliError } from "../errors";
import {
	assertDatabaseName,
	databaseUrl,
	SCRATCH_PREFIX,
	servicePort,
	withStartedDatabase,
} from "./database";
import { planJsonQuery, unwrapJsonErrors } from "./sql-statements";

export const SQL_SPEC = {
	name: "sql",
	summary: "Open the database's own client in this checkout's container",
	flags: {
		command: {
			kind: "string",
			short: "c",
			value: "<query>",
			description: "Run one query and exit; without it, an interactive shell",
		},
		"create-scratch": {
			kind: "string",
			value: "<name>",
			description:
				"(Re)create an empty Postgres database scratch_<name> and print its URL",
		},
		"drop-scratch": {
			kind: "string",
			value: "<name>",
			description: "Drop the database scratch_<name>",
		},
		json: {
			kind: "boolean",
			description:
				"With --command, print the rows as JSON (Postgres, ClickHouse)",
		},
		db: {
			kind: "string",
			value: "<database>",
			description:
				"Use another database of this checkout's Postgres, as it is (e.g. scratch_<name>)",
		},
		url: {
			kind: "boolean",
			description: "Print the Postgres database's URL instead of connecting",
		},
	},
	args: [
		{
			name: "<service>",
			description:
				"The database service (default: the config's first database)",
		},
	],
	passthrough:
		"Passed to the client (psql -tA, -v ON_ERROR_STOP=0, -f <host file>)",
	notes: [
		{
			command: "stdin",
			description:
				"Without -c, SQL piped or in a heredoc runs as a script; it stops at the first error",
		},
	],
	examples: [
		{
			command: "buncargo sql",
			description: "psql into this checkout's database",
		},
		{
			command: 'buncargo sql -c "select count(*) from users" --json',
			description: "One query, rows as JSON",
		},
		{ command: "buncargo sql redis -c 'GET key'", description: "redis-cli" },
		{
			command:
				"DATABASE_URL=$(buncargo sql --create-scratch=migcheck) bun test",
			description: "A throwaway database in this checkout's Postgres",
		},
		{
			command: "buncargo sql --db=scratch_migcheck -- -tA -f query.sql",
			description: "A file against an existing database, psql flags after --",
		},
		{
			command: "buncargo sql <<'SQL' ... SQL",
			description: "A script from a heredoc",
		},
	],
} as const satisfies CommandSpec;

const SCRATCH_NAME = /^[a-z][a-z0-9_]{0,40}$/;

/**
 * psql argv that drops (and for `create`, recreates) `scratch_<name>`.
 *
 * Always prefixed, so `--drop-scratch` can never reach a database the project
 * uses. Two `-c`s, because `CREATE DATABASE` refuses to run inside the one
 * transaction a single multi-statement `-c` becomes. Recreated on every
 * create: a migration check wants an empty database, not last run's.
 */
export function scratchCommand(
	credentials: ServiceCredentials,
	name: string,
	action: "create" | "drop",
): string[] {
	if (!SCRATCH_NAME.test(name)) {
		throw new CliError(
			`Scratch database names are lowercase letters, digits and _, starting with a letter: got "${name}".`,
		);
	}

	const database = `${SCRATCH_PREFIX}${name}`;
	return [
		"env",
		`PGPASSWORD=${credentials.password}`,
		// "does not exist, skipping" is the expected first run, not news.
		"PGOPTIONS=-c client_min_messages=warning",
		"psql",
		"-X",
		"-q",
		"-U",
		credentials.user,
		"-d",
		"postgres",
		"-v",
		"ON_ERROR_STOP=1",
		"-c",
		`drop database if exists ${database} with (force)`,
		...(action === "create" ? ["-c", `create database ${database}`] : []),
	];
}

/** Presets picked when no service is named: the SQL databases. */
const DEFAULT_PRESETS: readonly DockerPresetName[] = ["postgres", "clickhouse"];
const PRESET_LABELS: Partial<Record<DockerPresetName, string>> = {
	postgres: "Postgres",
	clickhouse: "ClickHouse",
};

/**
 * SQL for the client: one `-c` query, or a script on its stdin. A script's
 * `bytes` are fed as they are: a host file, or stdin when `--json` had to look
 * at it. Without them the client reads the caller's own stdin, unread.
 */
type SqlInput =
	{ kind: "query"; text: string } | { kind: "script"; bytes?: Uint8Array };

interface SqlClientInvocation {
	/** Argv inside the service's container. */
	command: string[];
	/** Bytes for the client's stdin; inherited when undefined. */
	stdin?: Uint8Array;
	/** `--json` wrapped the query in `json_agg`. */
	jsonWrapped: boolean;
	/** Why `--json` ran the SQL plain instead. */
	plainReason?: string;
}

/** The SQL `--json` decides on; `resolveInput` read a script's bytes for it. */
function sqlText(input: SqlInput): string {
	return input.kind === "query"
		? input.text
		: new TextDecoder().decode(input.bytes);
}

/**
 * The client argv for one preset, run inside its own container: the client
 * always matches the server, nothing has to be installed on the host, and the
 * credentials come from the config rather than a grep of the compose file.
 */
export function sqlClientCommand(
	preset: DockerPresetName,
	credentials: ServiceCredentials | undefined,
	options: {
		input?: SqlInput;
		json: boolean;
		/** Postgres: another database than the service's own. */
		database?: string;
		/** Arguments after `--`, for the client. */
		clientArgs: readonly string[];
	},
): SqlClientInvocation {
	const { input, json, clientArgs } = options;
	if (json && input === undefined) {
		throw new CliError(
			"--json needs SQL: pass --command, -- -f <file>, or pipe it on stdin.",
		);
	}

	const stdin = input?.kind === "script" ? input.bytes : undefined;

	return typedSwitch(
		preset,
		{
			postgres: () => {
				const { user, password, database } =
					credentials ?? postgresCredentials(undefined);
				const psql = [
					"env",
					`PGPASSWORD=${password}`,
					"psql",
					"-X",
					"-U",
					user,
					"-d",
					options.database ?? database,
				];
				if (input === undefined) {
					return { command: [...psql, ...clientArgs], jsonWrapped: false };
				}

				const plan = json ? planJsonQuery(sqlText(input)) : undefined;
				const stopOnError = ["-v", "ON_ERROR_STOP=1"];
				if (plan?.wrap) {
					return {
						command: [
							...psql,
							...stopOnError,
							"-A",
							"-t",
							...clientArgs,
							"-c",
							plan.statement,
						],
						jsonWrapped: true,
					};
				}

				// `-f -` rather than a bare stdin: psql then names the line of
				// an error (`psql:<stdin>:3: ERROR`).
				const source =
					input.kind === "query" ? ["-c", input.text] : ["-f", "-"];
				return {
					command: [...psql, ...stopOnError, ...clientArgs, ...source],
					stdin,
					jsonWrapped: false,
					plainReason: plan?.reason,
				};
			},
			clickhouse: () => {
				const client = [
					"clickhouse-client",
					...(credentials
						? [
								"--user",
								credentials.user,
								"--password",
								credentials.password,
								"--database",
								credentials.database,
							]
						: []),
				];
				const query = input?.kind === "query" ? ["--query", input.text] : [];
				const format = json ? ["--format", "JSONEachRow"] : [];
				return {
					command: [...client, ...query, ...format, ...clientArgs],
					stdin,
					jsonWrapped: false,
				};
			},
			redis: () => {
				if (json) throw new CliError("--json is not supported for redis.");
				const words =
					input?.kind === "query" ? splitCommandLine(input.text) : [];
				return {
					command: ["redis-cli", ...clientArgs, ...words],
					stdin,
					jsonWrapped: false,
				};
			},
		},
		(other) => {
			throw new CliError(`buncargo sql has no client for ${other} services.`);
		},
	);
}

/**
 * Pull psql's `-f <file>` out of the client arguments: psql runs in the
 * container and cannot see a host path, so the files are read here and fed
 * on its stdin instead. `-f -` is stdin itself.
 */
export function extractScriptFiles(clientArgs: readonly string[]): {
	files: string[];
	rest: string[];
} {
	const files: string[] = [];
	const rest: string[] = [];
	for (let index = 0; index < clientArgs.length; index++) {
		const arg = clientArgs[index];
		const next = clientArgs[index + 1];
		const separate = (arg === "-f" || arg === "--file") && next !== undefined;
		if (separate) {
			files.push(next);
			index++;
		} else if (arg.startsWith("--file=")) {
			files.push(arg.slice("--file=".length));
		} else if (arg.startsWith("-f") && arg.length > 2 && arg[2] !== "-") {
			files.push(arg.slice(2));
		} else {
			rest.push(arg);
		}
	}
	return { files, rest };
}

/** psql short options that take a value: the rest of their group is it. */
const PSQL_VALUE_OPTIONS = new Set("cdfFhLopPRTUv");
/** psql short options that do their own work instead of reading a script. */
const PSQL_OWN_WORK = new Set("clV?");

/**
 * Client arguments that give psql its own work (`-c`, `-l`, `--version`), so
 * stdin is left to it rather than run as a script. Short options may be
 * grouped (`-lqt`, `-tAc "…"`).
 */
export function psqlHasOwnInput(clientArgs: readonly string[]): boolean {
	return clientArgs.some((arg) => {
		const long = ["--command", "--list", "--help", "--version"];
		if (arg.startsWith("--")) {
			return long.some((name) => arg === name || arg.startsWith(`${name}=`));
		}
		if (!arg.startsWith("-")) return false;
		for (const letter of arg.slice(1)) {
			if (PSQL_OWN_WORK.has(letter)) return true;
			if (PSQL_VALUE_OPTIONS.has(letter)) return false;
		}
		return false;
	});
}

interface DatabaseService {
	name: string;
	preset: DockerPresetName;
	service: ResolvedService;
}

/**
 * The named service, or the config's first service of one of `presets`:
 * `--db` in a config that lists ClickHouse first means its Postgres.
 */
function pickService(
	services: Record<string, ResolvedService>,
	name: string | undefined,
	presets: readonly DockerPresetName[],
): DatabaseService {
	const candidates = Object.entries(services).flatMap(([key, service]) => {
		const { preset } = service;
		return preset ? [{ name: key, preset, service }] : [];
	});
	if (name !== undefined) {
		const found = candidates.find((candidate) => candidate.name === name);
		if (found) return found;
		throw new CliError(
			services[name]
				? `"${name}" is not a built-in database service buncargo has a client for.`
				: `No service named "${name}".`,
			[`Services: ${Object.keys(services).join(", ") || "(none)"}`],
		);
	}
	const found = candidates.find((candidate) =>
		presets.includes(candidate.preset),
	);
	if (!found) {
		const wanted = presets
			.map((preset) => PRESET_LABELS[preset] ?? preset)
			.join(" or ");
		throw new CliError(`This config has no ${wanted} service.`, [
			"Name one: buncargo sql <service>",
		]);
	}
	return found;
}

/**
 * What to say when the service has no running container. `dev --up-only`
 * already returns once the containers are up and leaves them running, so it
 * needs no `--detach`, which it refuses.
 */
function notRunningError(
	env: AnyDevEnvironment,
	{ name, preset }: DatabaseService,
): CliError {
	const hints = [
		"Start the containers (it returns once they are up; no --detach): buncargo dev --up-only",
	];
	if (preset === "postgres") {
		hints.push(
			`Or start only ${name} with a fresh database: buncargo sql --create-scratch=<name>`,
		);
	}

	return new CliError(`${name} is not running for ${env.projectName}.`, hints);
}

type SqlArguments = Parsed<typeof SQL_SPEC>;

/** The rules between `sql`'s flags. */
function refuseFlagConflicts({ values, passthrough }: SqlArguments): void {
	const query = values.command;
	const createScratch = values["create-scratch"];
	const dropScratch = values["drop-scratch"];
	const { db, url } = values;
	const scratch = createScratch ?? dropScratch;
	const runsSomething =
		query !== undefined || dropScratch !== undefined || passthrough.length > 0;

	const problems: string[] = [];
	if (createScratch !== undefined && dropScratch !== undefined) {
		problems.push("Choose either --create-scratch or --drop-scratch.");
	}
	if (scratch !== undefined && (query !== undefined || db !== undefined)) {
		problems.push(
			"--command and --db cannot be combined with a scratch database.",
		);
	}
	if (scratch !== undefined && passthrough.length > 0) {
		problems.push(
			"Arguments after -- cannot be combined with a scratch database.",
		);
	}
	if (url && runsSomething) {
		problems.push(
			"--url prints a URL and runs nothing: drop --command, --drop-scratch and arguments after --.",
		);
	}
	if (problems.length > 0) throw argumentsError(problems, "sql");
}

/** What `buncargo sql` reaches outside itself. */
export interface SqlDeps {
	loadEnv(): Promise<AnyDevEnvironment>;
	/** The argv into the service's container, or undefined when it is not running. */
	execArgv(
		env: AnyDevEnvironment,
		request: { serviceName: string; command: string[]; tty: boolean },
	): Promise<string[] | undefined>;
	/** Start one service, claimed like `dev --up-only` and held the same way. */
	startService(env: AnyDevEnvironment, serviceName: string): Promise<void>;
	stdinIsTerminal(): boolean;
	/** All of stdin; only called when it is not a terminal. */
	readStdin(): Promise<Uint8Array>;
	readFile(path: string): Promise<Uint8Array>;
	isInteractive(): boolean;
	spawn(
		argv: string[],
		io: {
			cwd: string;
			stdin?: Uint8Array;
			stdout: "inherit" | "ignore";
			/** Hand stderr to this instead of the terminal. */
			onStderr?: (text: string) => void;
		},
	): Promise<number>;
	print(line: string): void;
	warn(line: string): void;
}

async function readScriptFile(
	deps: SqlDeps,
	file: string,
): Promise<Uint8Array> {
	if (file === "-") return deps.readStdin();
	const path = resolve(file);
	try {
		return await deps.readFile(path);
	} catch (error) {
		throw new CliError(`Could not read ${path}: ${getErrorMessage(error)}`, [
			"-f reads a file on this machine, relative to the current directory.",
		]);
	}
}

/**
 * Where the SQL comes from. Stdin is read only when `--json` needs the text
 * to decide whether to wrap it; otherwise psql reads it unread, byte for
 * byte, however large. Host files are fed as bytes. Clients other than psql
 * get their arguments and stdin as they are.
 */
async function resolveInput(
	{ values: { command: query, json }, passthrough }: SqlArguments,
	preset: DockerPresetName,
	deps: SqlDeps,
): Promise<{ input?: SqlInput; clientArgs: readonly string[] }> {
	const psql = preset === "postgres";
	const { files, rest: clientArgs } = psql
		? extractScriptFiles(passthrough)
		: { files: [], rest: passthrough };

	if (query !== undefined) {
		if (files.length > 0) {
			throw argumentsError(
				["Pass SQL one way: --command or -f, not both."],
				"sql",
			);
		}
		return { input: { kind: "query", text: query }, clientArgs };
	}

	if (files.length === 0) {
		const ownInput = psql ? psqlHasOwnInput(clientArgs) : clientArgs.length > 0;
		if (ownInput || deps.stdinIsTerminal()) return { clientArgs };
	}

	// Piped SQL is a script like `-f -`.
	const sources = files.length > 0 ? files : ["-"];
	const stdinOnly = sources.length === 1 && sources[0] === "-";
	if (stdinOnly && !(psql && json)) {
		return { input: { kind: "script" }, clientArgs };
	}

	const parts: Uint8Array[] = [];
	for (const file of sources) parts.push(await readScriptFile(deps, file));
	return { input: { kind: "script", bytes: Buffer.concat(parts) }, clientArgs };
}

/**
 * Create or drop `scratch_<name>`. A created one answers with its URL alone on
 * stdout, so it can be captured:
 * `DATABASE_URL=$(buncargo sql --create-scratch=x) bun test`.
 */
async function runScratch(
	env: AnyDevEnvironment,
	target: DatabaseService,
	name: string,
	action: "create" | "drop",
	deps: SqlDeps,
): Promise<number> {
	const credentials = postgresCredentials(target.service);
	const request = {
		serviceName: target.name,
		command: scratchCommand(credentials, name, action),
		tty: false,
	};

	let argv = await deps.execArgv(env, request);
	// It is for a command about to run against it: start the one service it
	// lives in, as `dev --up-only` would, rather than send the caller off to
	// start the whole stack.
	if (!argv && action === "create") {
		await deps.startService(env, target.name);
		argv = await deps.execArgv(env, request);
	}
	if (!argv) throw notRunningError(env, target);

	const code = await deps.spawn(argv, { cwd: env.root, stdout: "ignore" });

	const port = env.ports[target.name];
	if (code === 0 && action === "create" && port !== undefined) {
		deps.print(databaseUrl(credentials, port, `${SCRATCH_PREFIX}${name}`));
	}
	return code;
}

/**
 * `buncargo sql`: the database's own client, inside this checkout's container,
 * so nobody greps the compose file for credentials or `docker exec`s into
 * another worktree's Postgres.
 */
export async function runSql(
	parsed: SqlArguments,
	deps: SqlDeps,
): Promise<number> {
	refuseFlagConflicts(parsed);
	const {
		values: { db, json, url, "create-scratch": create, "drop-scratch": drop },
		positionals: [service],
	} = parsed;
	if (db !== undefined) assertDatabaseName(db);

	const env = await deps.loadEnv();
	const postgresOnly =
		create !== undefined || drop !== undefined || db !== undefined || url;
	const target = pickService(
		env.services,
		service,
		postgresOnly ? ["postgres"] : DEFAULT_PRESETS,
	);
	if (postgresOnly && target.preset !== "postgres") {
		throw new CliError(
			`Scratch databases, --db and --url are Postgres only, and ${target.name} is ${target.preset}.`,
			["Name a Postgres service: buncargo sql <service> …"],
		);
	}

	if (create !== undefined) {
		return runScratch(env, target, create, "create", deps);
	}
	if (drop !== undefined) return runScratch(env, target, drop, "drop", deps);

	if (url) {
		const credentials = postgresCredentials(target.service);
		const port = servicePort(env, target.name);
		deps.print(databaseUrl(credentials, port, db ?? credentials.database));
		return 0;
	}

	const { input, clientArgs } = await resolveInput(parsed, target.preset, deps);
	const { command, stdin, jsonWrapped, plainReason } = sqlClientCommand(
		target.preset,
		target.service.credentials,
		{ input, json, database: db, clientArgs },
	);
	if (plainReason) {
		deps.warn(
			`--json prints the rows of one SELECT or WITH query; this SQL ${plainReason}, so it ran as plain SQL.`,
		);
	}

	const argv = await deps.execArgv(env, {
		serviceName: target.name,
		command,
		tty: input === undefined && deps.isInteractive(),
	});
	if (!argv) throw notRunningError(env, target);

	return deps.spawn(argv, {
		cwd: env.root,
		stdin,
		stdout: "inherit",
		onStderr: jsonWrapped
			? (text) => deps.warn(unwrapJsonErrors(text).trimEnd())
			: undefined,
	});
}

const PRODUCTION_SQL_DEPS: SqlDeps = {
	loadEnv: () => loadDevEnv(),
	execArgv: (env, request) =>
		containerRuntimeForEnv(env).execArgv({
			projectName: env.projectName,
			root: env.root,
			...request,
		}),
	// No idle hold: the service stays up for the command that uses it.
	startService: (env, serviceName) =>
		withStartedDatabase(
			env,
			serviceName,
			{ idleTimeoutMs: false },
			async () => {},
		),
	stdinIsTerminal: () => Boolean(process.stdin.isTTY),
	readStdin: async () => new Uint8Array(await Bun.stdin.arrayBuffer()),
	readFile: async (path) => new Uint8Array(await Bun.file(path).arrayBuffer()),
	isInteractive,
	spawn: async (argv, io) => {
		const child = Bun.spawn(argv, {
			cwd: io.cwd,
			stdin: io.stdin ?? "inherit",
			stdout: io.stdout,
			stderr: io.onStderr ? "pipe" : "inherit",
		});
		const stderr = io.onStderr ? await new Response(child.stderr).text() : "";
		const code = await child.exited;
		if (stderr) io.onStderr?.(stderr);
		return code;
	},
	print: (line) => console.log(line),
	warn: (line) => console.error(line),
};

export const sqlCommand = defineCommand({
	spec: SQL_SPEC,
	exits: {
		...BASE_EXITS,
		1: "bad arguments, or nothing to connect to; otherwise the client's own code",
	},
	run: (parsed) => runSql(parsed, PRODUCTION_SQL_DEPS),
});
