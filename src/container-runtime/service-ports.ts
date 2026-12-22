import { isDefined } from "hanzio";
import {
	classifyPortOccupant,
	createPortOwnerSnapshotAsync,
	formatPortOwner,
	type PortOwner,
	withBindProbe,
} from "../core/process";
import type { PortContainerOwner, ResolvedService } from "../types";
import { availableContainerRuntimes } from "./resolve";
import type { ContainerRuntimeAdapter } from "./types";

/**
 * Fail early when a foreign process or container already holds a service port.
 */
export async function assertServicePortsClaimable(
	runtime: ContainerRuntimeAdapter,
	services: Record<string, ResolvedService>,
	ports: Record<string, number>,
	context: {
		root: string;
		projectName: string;
		projectPrefix?: string;
		/** The ports the project's own containers hold, when the caller has just listed them. */
		containerOwners?: Map<number, PortContainerOwner>;
	},
	signal?: AbortSignal,
): Promise<void> {
	const targetPorts = Object.keys(services)
		.flatMap((serviceKey) => [
			ports[serviceKey],
			ports[`${serviceKey}Secondary`],
		])
		.filter(isDefined);
	if (targetPorts.length === 0) {
		return;
	}

	const snapshot = await createPortOwnerSnapshotAsync({
		runtime,
		ports: targetPorts,
		containers: context.containerOwners,
		signal,
	});

	const actionFor = (owner: PortOwner | null) =>
		classifyPortOccupant(owner, {
			root: context.root,
			projectName: context.projectName,
			runtime: runtime.name,
		});

	// Another project's container need not show here: `docker-proxy` runs as
	// root, unseen but for the port not binding, and a forwarder can run from
	// this checkout. So whatever is not our own container's is looked up in full.
	const ownerOf = withBindProbe(snapshot.owner);
	const isSettled = targetPorts.every((port) => {
		const action = actionFor(ownerOf(port));
		return action === "free" || action === "reuse";
	});
	if (isSettled) return;

	const diagnosis = await createPortOwnerSnapshotAsync({
		signal,
		runtime,
		ports: targetPorts,
		fallbackRuntimes: availableContainerRuntimes(),
	});
	for (const port of targetPorts) {
		// A port that only does not bind is left to `up`: a listener on another
		// address, or our own container on the host's network, is no conflict.
		const owner = diagnosis.owner(port) ?? snapshot.owner(port);
		if (!owner || actionFor(owner) !== "fail") continue;

		const { root, projectPrefix } = context;
		throw new Error(
			formatPortOwner(port, owner, {
				runtime: runtime.name,
				checkout:
					projectPrefix === undefined ? undefined : { root, projectPrefix },
			}),
		);
	}
}
