import { isOneOf, typedKeys } from "hanzio";
import type { DockerPresetName, ServiceEnvVarMap } from "../types";

/** The built-in presets and the env vars each derives. The preset types and the Compose builder registry follow it. */
export const BUILT_IN_SERVICE_ENV_VARS = {
	postgres: {
		DATABASE_URL: "url",
	},
	redis: {
		REDIS_URL: "url",
	},
	clickhouse: {
		CLICKHOUSE_URL: "url",
		CLICKHOUSE_NATIVE_PORT: "secondaryPort",
	},
	mailpit: {
		MAILPIT_URL: "url",
		SMTP_PORT: "secondaryPort",
	},
	typesense: {
		TYPESENSE_URL: "url",
	},
	minio: {
		MINIO_URL: "url",
	},
} satisfies Record<string, ServiceEnvVarMap>;

export const DOCKER_PRESET_NAMES: readonly DockerPresetName[] = typedKeys(
	BUILT_IN_SERVICE_ENV_VARS,
);

export function isDockerPresetName(value: unknown): value is DockerPresetName {
	return (
		typeof value === "string" && Object.hasOwn(BUILT_IN_SERVICE_ENV_VARS, value)
	);
}

/** Primary host-port transport. Custom services use raw TCP unless explicitly overridden. */
export function defaultServiceProtocol(
	preset: string | undefined,
): "http" | "tcp" {
	return isOneOf(["clickhouse", "mailpit", "typesense", "minio"], preset)
		? "http"
		: "tcp";
}
