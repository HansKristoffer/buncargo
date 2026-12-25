import { portOwnersOf } from "../container-runtime/containers";
import type { PortContainerOwner } from "../types";
import { listDockerContainers, listDockerContainersAsync } from "./containers";

/**
 * Which Docker container is publishing each host port, from one blocking
 * `docker ps`: for the synchronous port-owner lookups, which only ever ask
 * Docker. A Docker that cannot answer names no container;
 * the port's process owner still does.
 */
export function dockerContainerPortOwners(): Map<number, PortContainerOwner> {
	try {
		return portOwnersOf(listDockerContainers(), "docker");
	} catch {
		return new Map();
	}
}

/** What an async lookup that names no runtime asks. */
export const dockerListing = {
	name: "docker",
	containers: (signal?: AbortSignal) =>
		listDockerContainersAsync(undefined, { signal }),
} as const;
