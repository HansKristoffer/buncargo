import {
	type CheckoutPresence,
	checkoutPresence,
} from "../core/checkout-presence";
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
	containerRuntimesNotDown,
} from "./resolve";
import type { ContainerRuntimeAdapter } from "./types";

/**
 * Whether each claim's checkout is running, holds containers, or is idle:
 * the registry with one liveness read, and one listing of every runtime that
 * is up. Paid only when a range is full and by `ports`/`ports release
 * --idle`, never on a run's way up.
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

	const { containers, failed } = await readRuntimes(containerRuntimesNotDown());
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
 * runtime. Leaves claims intact when no container runtime answered or any
 * runtime failed to list, so volumes of deleted checkouts stay attributable
 * to their checkout until pruned.
 */
export async function gcDeletedOffsetClaims(options?: {
	runtimes?: readonly ContainerRuntimeAdapter[];
	presence?: (root: string) => CheckoutPresence;
}): Promise<string[]> {
	const allClaims = readAllOffsetClaims();
	const presence = options?.presence ?? checkoutPresence;
	const hasDeleted = Object.entries(allClaims).some(
		([key, claim]) => presence(offsetClaimRoot(key, claim)) === "deleted",
	);
	if (!hasDeleted) return [];

	const runtimes = options?.runtimes ?? availableContainerRuntimes();
	if (runtimes.length === 0) return [];

	const [{ live, held }, reading] = await Promise.all([
		readRunsWithLiveness(),
		readRuntimes(runtimes, { volumes: true }),
	]);
	if (reading.failed.length > 0 || reading.answered.length === 0) return [];

	const stale = staleDeletedClaims({
		claims: allClaims,
		checkoutPresence: presence,
		remainingRuns: [...live, ...held],
		remainingContainers: reading.containers,
		remainingVolumes: reading.volumes,
	});
	if (stale.length === 0) return [];

	const keys = stale.map((item) => item.key);
	await dropDeletedOffsetClaims(keys);
	return keys;
}
