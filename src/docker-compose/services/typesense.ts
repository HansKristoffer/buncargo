import type { BuiltInServiceEnvVarMap, ServiceConfig } from "../../types";
import {
	defineDockerService,
	type PresetServiceSharedOptions,
} from "./define-docker-service";
import { composeLiteral } from "./shared";

export type TypesenseServiceOptions = PresetServiceSharedOptions & {
	/** Bootstrap API key (default: `xyz`) */
	apiKey?: string;
};

export type TypesenseServiceConfig = ServiceConfig<
	BuiltInServiceEnvVarMap["typesense"],
	{ TYPESENSE_API_KEY: string }
> & { port: number };

export const typesenseDockerService = defineDockerService<
	TypesenseServiceOptions,
	TypesenseServiceConfig
>({
	preset: "typesense",
	defaults: {
		port: 8108,
		// The image ships neither wget nor curl, so any in-container HTTP probe
		// is permanently unhealthy. "tcp" emits no compose healthcheck and lets
		// buncargo's host-side port poll gate readiness instead.
		healthCheck: "tcp",
	},
	url: ({ host, port }) => `http://${host}:${port}`,
	enhanceServiceConfig: (base, options): TypesenseServiceConfig => ({
		...base,
		staticEnv: {
			TYPESENSE_API_KEY: options?.apiKey ?? "xyz",
		},
	}),
	build: ({ serviceKey, config, ports, healthcheck }) => {
		const apiKey = composeLiteral(
			String(config.staticEnv?.TYPESENSE_API_KEY ?? "xyz"),
		);

		return {
			service: {
				image: "typesense/typesense:29.0",
				restart: "on-failure",
				ports,
				volumes: [`${serviceKey}_data:/data`],
				environment: {
					TYPESENSE_API_KEY: apiKey,
				},
				command: `--data-dir /data --api-key=\${TYPESENSE_API_KEY:-${apiKey}} --enable-cors`,
				healthcheck: healthcheck(),
			},
			volume: `${serviceKey}_data`,
		};
	},
});
