/**
 * The `docker` binary every command in this folder is built from.
 *
 * Kept in one leaf module so `docker.binary` / `BUNCARGO_CONTAINER_BINARY` has
 * a single place to reach, rather than each command string spelling `docker`
 * itself and quietly ignoring the override.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isRecord } from "hanzio";
import {
	type RuntimeCliOptions,
	type RuntimeCliResult,
	runRuntimeCli,
	runRuntimeCliAsync,
} from "../container-runtime/runtime-cli";
import { readJsonDocumentSync } from "../core/registry-file";

export const DEFAULT_DOCKER_BINARY = "docker";
const DEFAULT_DOCKER_SOCKET = "/var/run/docker.sock";

/**
 * The local Docker Engine Unix socket path when the caller is targeting the
 * default Docker transport with no custom binary or non-default CLI context.
 * Returns `undefined` when callers must go through the Docker CLI instead.
 */
export function dockerUnixSocketPath(binary?: string): string | undefined {
	if (binary !== undefined && binary !== DEFAULT_DOCKER_BINARY) {
		return undefined;
	}
	if (process.env.DOCKER_CONTEXT) return undefined;

	const host = process.env.DOCKER_HOST;
	if (host !== undefined) {
		return host.startsWith("unix://")
			? host.slice("unix://".length)
			: undefined;
	}

	// Docker Desktop, Colima, OrbStack and Lima select a non-default context in
	// `~/.docker/config.json`; never bypass it to hit `/var/run/docker.sock`.
	const dockerConfigDir =
		process.env.DOCKER_CONFIG || join(homedir(), ".docker");
	const config = readJsonDocumentSync(
		join(dockerConfigDir, "config.json"),
		(value) => (isRecord(value) ? value : undefined),
	);
	const context =
		typeof config?.currentContext === "string" ? config.currentContext : "";
	if (context !== "" && context !== "default") return undefined;

	return existsSync(DEFAULT_DOCKER_SOCKET) ? DEFAULT_DOCKER_SOCKET : undefined;
}

/**
 * What a person runs to remove a Compose project's containers and networks by
 * name, volumes kept: what buncargo's own teardown does.
 */
export function manualComposeDownCommand(projectName: string): string {
	return `${DEFAULT_DOCKER_BINARY} compose -p ${projectName} down`;
}

export type DockerRunResult = RuntimeCliResult;

/**
 * Run `docker` as argv, without a shell. Every command in this folder goes
 * through here, so `docker.binary` reaches all of them.
 */
export function runDocker(
	binary: string = DEFAULT_DOCKER_BINARY,
	args: string[],
	options: RuntimeCliOptions = {},
): DockerRunResult {
	return runRuntimeCli(binary, args, options);
}

/** Async runtime execution keeps cancellation responsive during pulls and probes. */
export function runDockerAsync(
	binary: string = DEFAULT_DOCKER_BINARY,
	args: string[],
	options: RuntimeCliOptions = {},
): Promise<DockerRunResult> {
	return runRuntimeCliAsync(binary, args, options);
}
