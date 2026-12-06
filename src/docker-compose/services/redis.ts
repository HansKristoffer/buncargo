import type { ServiceConfig } from "../../types";
import {
	defineDockerService,
	type PresetServiceSharedOptions,
} from "./define-docker-service";

/** `redis://host:port` carries no credentials, so the preset takes none. */
export type RedisServiceOptions = PresetServiceSharedOptions;

export type RedisServiceConfig = ServiceConfig<{
	REDIS_URL: "url";
}> & { port: number };

export const redisDockerService = defineDockerService<
	RedisServiceOptions,
	RedisServiceConfig
>({
	preset: "redis",
	defaults: {
		port: 6379,
		healthCheck: "redis-cli",
	},
	env: {
		REDIS_URL: "url",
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
