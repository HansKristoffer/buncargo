import { withDeadline, withSignal } from "../core/deadline";
import { postgresUrl } from "./foreign-urls";

/** URL parameters only Prisma reads: Postgres and `psql` refuse them. */
const PRISMA_URL_PARAMS = [
	"schema",
	"connection_limit",
	"pool_timeout",
	"socket_timeout",
	"pgbouncer",
	"statement_cache_size",
];

/** `value` as a Postgres client takes it, Prisma's `schema` as the search path. */
export function clientUrl(value: string): string {
	const url = postgresUrl(value);
	const params = url?.searchParams;
	if (!url || !PRISMA_URL_PARAMS.some((name) => params?.has(name))) {
		return value;
	}

	const schema = url.searchParams.get("schema");
	for (const name of PRISMA_URL_PARAMS) url.searchParams.delete(name);
	if (schema) url.searchParams.set("options", `-csearch_path="${schema}"`);
	return url.href;
}

/** The rows of one query, over a connection of its own. */
export function queryPostgres<T>(
	url: string,
	query: string,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<T[]> {
	return withDeadline(
		async (querySignal) => {
			// Node consumers can import the library without loading this Bun-only shortcut.
			const { SQL } = await import("bun");
			querySignal.throwIfAborted();
			const sql = new SQL(clientUrl(url), { max: 1 });
			try {
				return await withSignal(sql.unsafe<T[]>(query).execute(), querySignal);
			} finally {
				// Ends an unanswered query too. `query.cancel()` would also raise an
				// error nothing can catch, which ends a dev run. A failing close
				// replaces neither the rows nor the query's own error.
				await sql.close({ timeout: 0 }).catch(() => {});
			}
		},
		timeoutMs,
		signal,
	);
}
