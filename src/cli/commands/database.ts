import { withDeadline, withSignal } from "../../core/deadline";
import { CommandSignalError } from "../../core/process/exec";
import {
	type Credentials,
	postgresCredentials,
} from "../../core/service-identity";
import type {
	AnyDevEnvironment,
	ResolvedService,
	WithServicesOptions,
} from "../../types";
import { CliError } from "../errors";

/**
 * This checkout's Postgres databases as `sql` and `--db` (`exec`, `prisma`)
 * reach them: their names, URLs and the service's host port.
 */

/** What `sql --create-scratch=<name>` prefixes, so a drop never reaches the project's own. */
export const SCRATCH_PREFIX = "scratch_";

/**
 * Database names `sql --db` and `exec --db` take. They reach psql as one argv
 * entry and a URL path, never SQL, but a value with `=` or `://` would make
 * psql read it as a connection string.
 */
const DATABASE_NAME = /^[A-Za-z_][A-Za-z0-9_$-]{0,62}$/;

export function assertDatabaseName(name: string, flag: string): void {
	if (DATABASE_NAME.test(name)) return;
	throw new CliError(
		`${flag} takes a database name (letters, digits, _, $ and -, starting with a letter or _): got "${name}".`,
	);
}

/** The host-side URL of one database in this checkout's Postgres. */
export function databaseUrl(
	credentials: Credentials,
	port: number,
	database: string,
): string {
	const url = new URL(`postgresql://localhost:${port}`);
	url.username = credentials.user;
	url.password = credentials.password;
	url.pathname = `/${encodeURIComponent(database)}`;
	return url.toString();
}

/** The host port of service `name`, which a database URL needs. */
export function servicePort(env: AnyDevEnvironment, name: string): number {
	const port = (env.ports as Record<string, number | undefined>)[name];
	if (port !== undefined) return port;
	throw new CliError(`${name} has no port in ${env.projectName}.`, [
		"Give the service a port in dev.config.ts, as service.postgres() does.",
	]);
}

/** The first service built on the Postgres preset, for `--db`. */
function findPostgresService(
	services: Record<string, ResolvedService>,
): { name: string; service: ResolvedService } | undefined {
	for (const [name, service] of Object.entries(services)) {
		if (service.preset === "postgres") return { name, service };
	}

	return undefined;
}

interface DatabaseTarget {
	/** Hostnames that reach the service from this machine. */
	hosts: ReadonlySet<string>;
	port: number;
	database: string;
}

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

export function databaseTarget(
	port: number,
	database: string,
	serviceUrl: string | undefined,
): DatabaseTarget {
	const hosts = new Set(LOOPBACK_HOSTS);
	if (serviceUrl !== undefined && URL.canParse(serviceUrl)) {
		hosts.add(new URL(serviceUrl).hostname);
	}

	return { hosts, port, database };
}

function pointsAt(value: string, target: DatabaseTarget): URL | undefined {
	if (!/^postgres(ql)?:\/\//.test(value) || !URL.canParse(value)) {
		return undefined;
	}

	const url = new URL(value);
	const samePlace =
		target.hosts.has(url.hostname) && url.port === String(target.port);
	if (!samePlace) return undefined;

	try {
		const database = decodeURIComponent(url.pathname.slice(1));
		return database === target.database ? url : undefined;
	} catch {
		// A malformed escape names no database of ours.
		return undefined;
	}
}

/**
 * Every variable whose URL points at `target`'s database, pointed at `name`
 * instead: user, password and query string (`?schema=`) stay as they were. A
 * URL to another database on the same server (a Prisma shadow database)
 * keeps its own.
 */
export function pointEnvAtDatabase(
	env: Readonly<Record<string, string | undefined>>,
	target: DatabaseTarget,
	name: string,
): Record<string, string> {
	const rewritten: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		const url = value === undefined ? undefined : pointsAt(value, target);
		if (!url) continue;

		url.pathname = `/${encodeURIComponent(name)}`;
		rewritten[key] = url.toString();
	}

	return rewritten;
}

const CANCEL_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Run `use` with the database `service` claimed and started outside `dev`,
 * as `dev --up-only` and `buncargo run` do: the claim comes before the
 * container, so `ls`, `stop` and BuncargoBar see the run, and the sweep
 * never reads a half-started service as a crash. Ctrl-C, SIGTERM and SIGHUP
 * cancel the start (rejecting with a `CommandSignalError`) and still release
 * the claim, into the hold `claim` names. stdout stays the command's.
 */
export async function withStartedDatabase<T>(
	env: AnyDevEnvironment,
	service: string,
	claim: WithServicesOptions["claim"],
	use: () => Promise<T>,
): Promise<T> {
	const controller = new AbortController();
	const cancel = (signal: NodeJS.Signals) =>
		controller.abort(new CommandSignalError(signal));
	for (const name of CANCEL_SIGNALS) process.on(name, cancel);

	console.error(`Starting ${service} for ${env.projectName}…`);
	try {
		return await env.withServices(
			[service],
			{ claim, verbose: false, signal: controller.signal },
			use,
		);
	} finally {
		for (const name of CANCEL_SIGNALS) process.off(name, cancel);
	}
}

/**
 * Whether `name` exists on the server `url` reaches; undefined when the
 * server cannot be asked (not running, refused the login).
 */
async function databaseExists(
	url: string,
	name: string,
): Promise<boolean | undefined> {
	try {
		return await withDeadline(async (signal) => {
			const { SQL } = await import("bun");
			const sql = new SQL(url, { max: 1, connectionTimeout: 2 });
			try {
				const rows = await withSignal(
					sql`select 1 from pg_database where datname = ${name}`.execute(),
					signal,
				);
				return rows.length > 0;
			} finally {
				await sql.close({ timeout: 0 });
			}
		}, 3000);
	} catch {
		return undefined;
	}
}

/** What `--db` reaches outside itself. */
const SYSTEM_DATABASE_DEPS = {
	exists: databaseExists,
	/** The variables the command would see before the rewrite. */
	inherited: process.env as Readonly<Record<string, string | undefined>>,
};

/**
 * The variables `--db=<name>` overrides: every one whose URL points at this
 * checkout's Postgres database, pointed at `name`. Refuses a database that
 * does not exist, and a config where nothing would change, rather than run
 * the command against the checkout's own database.
 */
export async function databaseOverrides(
	env: AnyDevEnvironment,
	app: string | undefined,
	name: string,
	deps: typeof SYSTEM_DATABASE_DEPS = SYSTEM_DATABASE_DEPS,
): Promise<Record<string, string>> {
	assertDatabaseName(name, "--db");
	const postgres = findPostgresService(env.services);
	if (!postgres) {
		throw new CliError(
			"--db needs a Postgres service, and this config has none.",
		);
	}

	const port = servicePort(env, postgres.name);
	const credentials = postgresCredentials(postgres.service);
	const ownDatabase = credentials.database;

	const exists = await deps.exists(
		databaseUrl(credentials, port, ownDatabase),
		name,
	);
	if (exists === undefined) {
		throw new CliError(
			`Could not reach ${postgres.name} for ${env.projectName} on port ${port} to find database "${name}".`,
			[
				"Start it: buncargo sql --create-scratch=<name>, or buncargo dev --up-only",
			],
		);
	}

	if (!exists) {
		const scratch = name.startsWith(SCRATCH_PREFIX)
			? name.slice(SCRATCH_PREFIX.length)
			: undefined;
		const create =
			scratch === undefined
				? `Create one: buncargo sql --create-scratch=<name>, then pass --db=${SCRATCH_PREFIX}<name>`
				: `Create it: buncargo sql --create-scratch=${scratch}`;
		throw new CliError(
			`Database "${name}" does not exist in ${postgres.name} (port ${port}).`,
			[create, `List them: buncargo sql -c '\\l'`],
		);
	}

	const isKnownApp = app !== undefined && app in env.apps;
	const computed: Record<string, string> = isKnownApp
		? env.buildAppEnvVars(app)
		: env.buildEnvVars();
	const serviceUrl = (env.urls as Record<string, string | undefined>)[
		postgres.name
	];
	const overrides = pointEnvAtDatabase(
		{ ...deps.inherited, ...computed },
		databaseTarget(port, ownDatabase, serviceUrl),
		name,
	);
	if (Object.keys(overrides).length === 0) {
		throw new CliError(
			`No variable points at ${postgres.name}'s database "${ownDatabase}" on port ${port}, so --db=${name} would change nothing.`,
			["See the variables: buncargo env"],
		);
	}

	return overrides;
}
