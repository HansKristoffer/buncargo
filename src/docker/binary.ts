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
import { isRecord, isString } from "hanzio";
import {
	type RuntimeCliOptions,
	type RuntimeCliResult,
	runRuntimeCli,
	runRuntimeCliAsync,
} from "../container-runtime/runtime-cli";
import { object } from "../core/json-shape";
import { readJsonDocumentSync } from "../core/registry-file";
import { sha256Hex } from "../core/sha256";

export const DEFAULT_DOCKER_BINARY = "docker";
const DEFAULT_DOCKER_SOCKET = "/var/run/docker.sock";

/** A Docker context, as `docker context create` stores it. */
const isContext = object({
	Endpoints: object({ docker: object({ Host: isString }) }),
});

/** The path of a `unix://` address. */
function socketIn(host: string | undefined): string | undefined {
	return host?.startsWith("unix://") ? host.slice("unix://".length) : undefined;
}

/**
 * The Unix socket of the Docker Engine the `docker` command would reach.
 * Docker Desktop, OrbStack and Colima each pick a context of their own in
 * `~/.docker/config.json`, whose socket is the one to ask, never the default.
 * Undefined when only the command knows the way: a pinned binary, a remote
 * daemon, or a `DOCKER_CONTEXT`.
 */
export function dockerUnixSocketPath(binary?: string): string | undefined {
	if (binary !== undefined && binary !== DEFAULT_DOCKER_BINARY) {
		return undefined;
	}
	if (process.env.DOCKER_CONTEXT) return undefined;

	const host = process.env.DOCKER_HOST;
	if (host !== undefined) return socketIn(host);

	const dir = process.env.DOCKER_CONFIG || join(homedir(), ".docker");
	const config = readJsonDocumentSync(join(dir, "config.json"), isRecord);
	const context = config?.currentContext;
	if (isString(context) && context !== "" && context !== "default") {
		const meta = join(dir, "contexts/meta", sha256Hex(context), "meta.json");
		const stored = readJsonDocumentSync(meta, isContext);
		return socketIn(stored?.Endpoints.docker.Host);
	}

	return existsSync(DEFAULT_DOCKER_SOCKET) ? DEFAULT_DOCKER_SOCKET : undefined;
}

/**
 * What a person runs to remove a Compose project's containers and networks by
 * name, volumes kept: what buncargo's own teardown does.
 */
export function manualComposeDownCommand(projectName: string): string {
	return `${DEFAULT_DOCKER_BINARY} compose -p ${projectName} down`;
}

/**
 * Run `docker` as argv, without a shell. Every command in this folder goes
 * through here, so `docker.binary` reaches all of them.
 */
export function runDocker(
	binary: string = DEFAULT_DOCKER_BINARY,
	args: string[],
	options?: Pick<RuntimeCliOptions, "timeoutMs">,
): RuntimeCliResult {
	return runRuntimeCli(binary, args, options);
}

/** Async runtime execution keeps cancellation responsive during pulls and probes. */
export function runDockerAsync(
	binary: string = DEFAULT_DOCKER_BINARY,
	args: string[],
	options?: RuntimeCliOptions,
): Promise<RuntimeCliResult> {
	return runRuntimeCliAsync(binary, args, options);
}
