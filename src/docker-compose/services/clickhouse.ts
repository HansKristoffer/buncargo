import type { ServiceConfig } from "../../types";
import {
	defineDockerService,
	type PresetServiceCredentialOptions,
	type PresetServiceSecondaryPortOptions,
} from "./define-docker-service";
import { composeLiteral } from "./shared";

export type ClickhouseServiceOptions = PresetServiceCredentialOptions &
	PresetServiceSecondaryPortOptions;

export type ClickhouseServiceConfig = ServiceConfig<{
	CLICKHOUSE_URL: "url";
	CLICKHOUSE_NATIVE_PORT: "secondaryPort";
}> & {
	secondaryPort: number;
} & { port: number };

/** The native protocol's port: the secondary one. */
const NATIVE_PORT = 9000;

const CREDENTIALS = {
	user: "default",
	password: "clickhouse",
	database: "default",
};

export const clickhouseDockerService = defineDockerService<
	ClickhouseServiceOptions,
	ClickhouseServiceConfig
>({
	preset: "clickhouse",
	defaults: {
		port: 8123,
		secondaryPort: NATIVE_PORT,
		healthCheck: "http",
	},
	env: {
		CLICKHOUSE_URL: "url",
		CLICKHOUSE_NATIVE_PORT: "secondaryPort",
	},
	credentials: CREDENTIALS,
	url: ({ host, port, credentials }) =>
		`http://${credentials?.user}:${credentials?.password}@${host}:${port}/${credentials?.database}`,
	enhanceServiceConfig: (base, options): ClickhouseServiceConfig => ({
		...base,
		secondaryPort: options?.secondaryPort ?? NATIVE_PORT,
		database: options?.database,
		user: options?.user,
		password: options?.password,
	}),
	build: ({ serviceKey, config, ports, healthcheck }) => {
		// Filled by `resolveConfig`; a hand-resolved service may leave them out.
		const user = composeLiteral(config.credentials?.user ?? CREDENTIALS.user);
		const password = composeLiteral(
			config.credentials?.password ?? CREDENTIALS.password,
		);
		const database = composeLiteral(
			config.credentials?.database ?? CREDENTIALS.database,
		);

		return {
			service: {
				image: "clickhouse/clickhouse-server:24-alpine",
				ports,
				volumes: [`${serviceKey}_data:/var/lib/clickhouse`],
				environment: {
					CLICKHOUSE_USER: user,
					CLICKHOUSE_PASSWORD: password,
					CLICKHOUSE_DB: database,
				},
				ulimits: {
					nofile: {
						soft: 262144,
						hard: 262144,
					},
				},
				healthcheck: healthcheck({ user }),
			},
			volume: `${serviceKey}_data`,
		};
	},
});
