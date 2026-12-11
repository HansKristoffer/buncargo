import { typedSwitch } from "hanzio";
import { sha256Hex } from "../core/sha256";
import { interpolate } from "../docker-compose/interpolate";
import type {
	ContainerRuntimeName,
	DockerComposeServiceRaw,
	ResolvedComposeService,
} from "../types";

/**
 * The name a service's container has on each runtime: what `docker exec`,
 * `container exec` and the run registry's `container.name` take. A leaf, so
 * publishing a run never loads a runtime adapter for it.
 */

/**
 * Apple container IDs accept `[a-zA-Z0-9_.-]` and must start alphanumerically.
 */
export function sanitizeContainerName(name: string): string {
	const sanitized = name.replace(/[^a-zA-Z0-9_.-]/g, "-");
	return /^[a-zA-Z0-9]/.test(sanitized) ? sanitized : `c-${sanitized}`;
}

/** Apple rejects a longer container ID: it doubles as the hostname. */
const MAX_CONTAINER_NAME_LENGTH = 63;

/**
 * Apple `container`'s name for a service, `<project>-<service>`. Project
 * names have no length limit (a long worktree name lands in them), so an
 * over-long name keeps its readable head and ends in a hash of the whole,
 * which keeps two long names that share a head apart.
 */
export function containerNameFor(
	projectName: string,
	serviceName: string,
): string {
	const name = sanitizeContainerName(`${projectName}-${serviceName}`);
	if (name.length <= MAX_CONTAINER_NAME_LENGTH) return name;

	const hash = sha256Hex(name).slice(0, 8);
	return `${name.slice(0, MAX_CONTAINER_NAME_LENGTH - hash.length - 1)}-${hash}`;
}

function composeContainerName(
	docker: ResolvedComposeService["docker"] | undefined,
): DockerComposeServiceRaw["container_name"] {
	if (docker === undefined) return undefined;
	return docker.kind === "raw"
		? docker.service.container_name
		: docker.override?.container_name;
}

/** The variables `docker compose` interpolates `container_name` with that a run can know. */
function composeNameEnv(projectName: string): Record<string, string> {
	return {
		...Object.fromEntries(
			Object.entries(process.env).filter(
				(entry): entry is [string, string] => entry[1] !== undefined,
			),
		),
		COMPOSE_PROJECT_NAME: projectName,
	};
}

/**
 * The container `service` runs as on `runtime` in Compose project
 * `projectName`. Docker Compose names it `<project>-<service>-1` (buncargo
 * never scales a service past one replica; `COMPOSE_COMPATIBILITY` would make
 * the separator `_`) unless the service sets `container_name`, interpolated as
 * Compose does it (`${COMPOSE_PROJECT_NAME}` and the environment; a config
 * env var a name reads is not known here). Apple `container` ignores
 * `container_name`.
 */
export function serviceContainerName(
	runtime: ContainerRuntimeName,
	projectName: string,
	service: {
		serviceName: string;
		docker?: ResolvedComposeService["docker"];
	},
): string {
	return typedSwitch(runtime, {
		docker: () => {
			const named = composeContainerName(service.docker);
			return named === undefined
				? `${projectName}-${service.serviceName}-1`
				: interpolate(named, composeNameEnv(projectName));
		},
		apple: () => containerNameFor(projectName, service.serviceName),
	});
}
