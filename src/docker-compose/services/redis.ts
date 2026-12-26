import type { BuiltInServiceEnvVarMap, ServiceConfig } from "../../types";
import {
	defineDockerService,
	type PresetServiceSharedOptions,
} from "./define-docker-service";

/** `redis://host:port` carries no credentials, so the preset takes none. */
export type RedisServiceOptions = PresetServiceSharedOptions;

export type RedisServiceConfig = ServiceConfig<
	BuiltInServiceEnvVarMap["redis"]
> & { port: number };

export const redisDockerService = defineDockerService<
	RedisServiceOptions,
	RedisServiceConfig
>({
	preset: "redis",
	defaults: {
		port: 6379,
		healthCheck: "redis-cli",
	},
	url: ({ host, port }) => `redis://${host}:${port}`,
	build: ({ ports, healthcheck }) => ({
		service: {
			image: "redis:7-alpine",
			ports,
			healthcheck: healthcheck(),
		},
	}),
});
