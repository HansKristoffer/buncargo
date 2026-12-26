import { isOneOf, typedSwitch } from "hanzio";
import type { ContainerRuntimeName, ContainerRuntimeSelection } from "../types";

/** Imports no adapter: `src/config` validates a runtime name against this. */

const CONTAINER_RUNTIME_NAMES = ["docker", "apple"] as const;

export const CONTAINER_RUNTIME_SELECTIONS = [
	...CONTAINER_RUNTIME_NAMES,
	"auto",
] as const;

export const DEFAULT_CONTAINER_RUNTIME: ContainerRuntimeName = "docker";

export function isContainerRuntimeSelection(
	value: unknown,
): value is ContainerRuntimeSelection {
	return isOneOf(CONTAINER_RUNTIME_SELECTIONS, value);
}

/** Human-readable name used in status output and error messages. */
export function containerRuntimeDisplayName(
	name: ContainerRuntimeName,
): string {
	return typedSwitch(name, {
		docker: () => "Docker",
		apple: () => "Apple container",
	});
}
