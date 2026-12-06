/**
 * The `docker` binary every command in this folder is built from.
 *
 * Kept in one leaf module so `docker.binary` / `BUNCARGO_CONTAINER_BINARY` has
 * a single place to reach, rather than each command string spelling `docker`
 * itself and quietly ignoring the override.
 */

import {
	type RuntimeCliOptions,
	type RuntimeCliResult,
	runRuntimeCli,
	runRuntimeCliAsync,
} from "../container-runtime/runtime-cli";

export const DEFAULT_DOCKER_BINARY = "docker";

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
