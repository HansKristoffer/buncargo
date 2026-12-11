import type { ServiceConfig } from "../../types";
import {
	defineDockerService,
	type PresetServiceCredentialOptions,
} from "./define-docker-service";
import { composeLiteral } from "./shared";

const FAST_POSTGRES_COMMAND = [
	"postgres",
	"-c",
	"fsync=off",
	"-c",
	"synchronous_commit=off",
	"-c",
	"full_page_writes=off",
] as const;

export type PostgresServiceOptions = PresetServiceCredentialOptions &
	Pick<ServiceConfig, "urlParams"> & {
		/**
		 * Disable crash-safety fsyncs (`fsync=off`, `synchronous_commit=off`,
		 * `full_page_writes=off`) for faster local migrations and seeding.
		 * Safe for disposable dev databases; ignored when `docker.command` is set.
		 */
		fast?: boolean;
	};

export type PostgresServiceConfig = ServiceConfig<{
	DATABASE_URL: "url";
}> & { port: number };

/**
 * Postgres 18+ images declare `VOLUME /var/lib/postgresql` rather than
 * `/var/lib/postgresql/data`, and expect `PGDATA` inside a subdirectory when a
 * volume is mounted at `/var/lib/postgresql/data`. Existing pg16/pg17 volumes
 * keep their layout untouched so nothing hides an existing database.
 */
function needsPostgres18Pgdata(image: string | undefined): boolean {
	if (!image) return false;
	const [withoutDigest] = image.split("@");
	const slash = withoutDigest.lastIndexOf("/");
	const colon = withoutDigest.indexOf(":", slash + 1);
	if (colon === -1) return false;
	const tag = withoutDigest.slice(colon + 1);
	const match = /^(?:pg)?(\d+)(?:$|[.-])/.exec(tag);
	return match !== null && Number.parseInt(match[1], 10) >= 18;
}

const CREDENTIALS = {
	user: "postgres",
	password: "postgres",
	database: "postgres",
};

export const postgresDockerService = defineDockerService<
	PostgresServiceOptions,
	PostgresServiceConfig
>({
	preset: "postgres",
	defaults: {
		port: 5432,
		healthCheck: "pg_isready",
	},
	env: {
		DATABASE_URL: "url",
	},
	credentials: CREDENTIALS,
	url: ({ host, port, credentials, urlParams }) => {
		const base = `postgresql://${credentials?.user}:${credentials?.password}@${host}:${port}/${credentials?.database}`;
		const entries = urlParams ? Object.entries(urlParams) : [];
		if (entries.length === 0) return base;
		return `${base}?${new URLSearchParams(entries).toString()}`;
	},
	enhanceServiceConfig: (base, options): PostgresServiceConfig => {
		const fastDocker =
			options?.fast && options.docker?.command === undefined
				? {
						kind: "preset" as const,
						preset: "postgres" as const,
						service: {
							...options.docker,
							command: [...FAST_POSTGRES_COMMAND],
						},
					}
				: undefined;
		return {
			...base,
			...(fastDocker ? { docker: fastDocker } : {}),
			database: options?.database,
			user: options?.user,
			password: options?.password,
			urlParams: options?.urlParams,
		};
	},
	build: ({ serviceKey, config, runtime, ports, healthcheck }) => {
		// Filled by `resolveConfig`; a hand-resolved service may leave them out.
		const user = composeLiteral(config.credentials?.user ?? CREDENTIALS.user);
		const password = composeLiteral(
			config.credentials?.password ?? CREDENTIALS.password,
		);
		const database = composeLiteral(
			config.credentials?.database ?? CREDENTIALS.database,
		);

		const overrideImage =
			config.docker.kind === "preset"
				? config.docker.override?.image
				: undefined;
		const needsSubdirPgdata =
			runtime === "apple" || needsPostgres18Pgdata(overrideImage);

		return {
			service: {
				image: "pgvector/pgvector:pg16",
				ports,
				volumes: [`${serviceKey}_data:/var/lib/postgresql/data`],
				environment: {
					POSTGRES_USER: user,
					POSTGRES_PASSWORD: password,
					POSTGRES_DB: database,
					// Apple's named volumes are formatted block devices, so the
					// mount root already holds a `lost+found` and `initdb`
					// refuses a non-empty data directory. Postgres 18+: see
					// `needsPostgres18Pgdata`.
					...(needsSubdirPgdata
						? { PGDATA: "/var/lib/postgresql/data/pgdata" }
						: {}),
				},
				healthcheck: healthcheck({ user }),
			},
			volume: `${serviceKey}_data`,
		};
	},
});
