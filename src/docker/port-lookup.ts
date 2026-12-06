import {
	containerPortOwners,
	portOwnersOf,
} from "../container-runtime/containers";
import type { PortContainerOwner } from "../types";
import { listDockerContainers, listDockerContainersAsync } from "./containers";

/**
 * Which Docker container is publishing each host port, from one blocking
 * `docker ps`: for the synchronous port-owner lookups, which only ever ask
 * Docker. A Docker that cannot answer names no container;
 * the port's process owner still does.
 */
export function dockerContainerPortOwners(
	binary?: string,
): Map<number, PortContainerOwner> {
	try {
		return portOwnersOf(listDockerContainers(binary), "docker");
	} catch {
		return new Map();
	}
}

/** The same from the async listing, for a lookup that names no runtime. */
export function dockerContainerPortOwnersAsync(
	signal?: AbortSignal,
): Promise<Map<number, PortContainerOwner>> {
	const docker = {
		name: "docker" as const,
		containers: (listing?: AbortSignal) =>
			listDockerContainersAsync(undefined, { signal: listing }),
	};
	return containerPortOwners(docker, signal);
}
