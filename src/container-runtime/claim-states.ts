import { checkoutDeleted, checkoutPresence } from "../core/checkout-presence";
import {
	dropDeletedOffsetClaims,
	type OffsetClaim,
	offsetClaimRoot,
	readAllOffsetClaims,
} from "../core/offset-claims";
import { type ClaimState, claimStates } from "../core/port-exhaustion";
import { readRunsWithLiveness } from "../core/run-registry";
import { readRuntimes } from "./containers";
import { staleDeletedClaims } from "./gc";
import { isContainerUp } from "./inventory";
import {
	availableContainerRuntimes,
	containerRuntimeCandidates,
} from "./resolve";
import type { ContainerRuntimeAdapter } from "./types";

/**
 * Whether each claim's checkout is running, holds containers, or is idle.
 * Paid only when a range is full and by `ports`, never on a run's way up.
 *
 * Throws when the registry cannot be read or a runtime that is not down
 * fails to list, rather than reading its containers as none: then no claim
 * may be read as idle. Only a runtime that is down runs no container; one
 * that refuses this user or does not answer may run them all.
 */
export async function readClaimStates(
	claims: Record<string, OffsetClaim>,
): Promise<Record<string, ClaimState>> {
	const { live, held } = await readRunsWithLiveness();

	const notDown = containerRuntimeCandidates().filter(
		(runtime) => runtime.availability().state !== "down",
	);
	const { containers, failed } = await readRuntimes(notDown);
	const [failure] = failed;
	if (failure) throw failure.error;
	const runningProjects = new Set(
		containers.filter(isContainerUp).map((container) => container.project),
	);

	return claimStates(claims, {
		liveRoots: new Set(live.map((run) => run.root)),
		heldRoots: new Set(held.map((run) => run.root)),
		runningProjects,
	});
}

/**
 * Drop claims in `offsets.json` whose checkout directory is confirmed deleted
 * and that have no remaining run, container, or volume on any reachable
 * runtime. Leaves claims intact when no container runtime is up, and throws
 * when one fails to list, so volumes of deleted checkouts stay attributable
 * to their checkout until pruned.
 */
export async function gcDeletedOffsetClaims(options?: {
	runtimes?: readonly ContainerRuntimeAdapter[];
}): Promise<string[]> {
	const allClaims = readAllOffsetClaims();
	const hasDeleted = Object.entries(allClaims).some(([key, claim]) =>
		checkoutDeleted(offsetClaimRoot(key, claim)),
	);
	if (!hasDeleted) return [];

	const runtimes = options?.runtimes ?? availableContainerRuntimes();
	if (runtimes.length === 0) return [];

	const [{ runs, live, held }, reading] = await Promise.all([
		readRunsWithLiveness(),
		readRuntimes(runtimes, { volumes: true }),
	]);
	const [failure] = reading.failed;
	if (failure) throw failure.error;

	const stale = staleDeletedClaims({
		claims: allClaims,
		checkoutPresence,
		// A stack still to be stopped (Supabase's) holds ports no listing shows.
		remainingRuns: [
			...live,
			...held,
			...runs.filter((run) => run.stacks?.length),
		],
		remainingContainers: reading.containers,
		remainingVolumes: reading.volumes,
	});
	const keys = stale.map((item) => item.key);
	await dropDeletedOffsetClaims(keys);
	return keys;
}
