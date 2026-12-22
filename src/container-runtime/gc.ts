/**
 * Machine-wide garbage collection planning (`buncargo gc`).
 *
 * Pure decisions built on the existing concern owners: `decideSweep` for
 * orphaned containers and integration stacks, `decideVolume` for deleted
 * checkouts' unused volumes, and `checkoutPresence` for stale port claims.
 */

import type { CheckoutPresence } from "../core/checkout-presence";
import type { OffsetClaim } from "../core/offset-claims";
import type { RunEntry } from "../core/run-registry";
import type {
	BuncargoContainer,
	BuncargoVolume,
	ContainerRuntimeName,
} from "../types";
import { sameStack } from "./foreign-stack";
import { type ContainerGroup, groupBuncargoContainers } from "./inventory";
import { claimedCheckouts, claimedStack, volumeStateOf } from "./prune";
import { integrationStackVerdict, runFor, stackVerdict } from "./sweep";
import { decideVolume } from "./volume-decision";

interface GcStackItem {
	projectName: string;
	root: string;
	/** Container runtime name, or an integration stack's name (e.g. `supabase`). */
	runtime: ContainerRuntimeName | string;
	reason: string;
}

interface GcVolumeItem {
	name: string;
	project: string;
	runtime: ContainerRuntimeName;
	root: string;
	reason: string;
}

export interface GcClaimItem {
	key: string;
	root: string;
	projectName: string;
	offset: number;
	reason: string;
}

export interface GcPlan {
	stacks: GcStackItem[];
	volumes: GcVolumeItem[];
	claims: GcClaimItem[];
}

export interface GcPlanInput {
	containers: readonly BuncargoContainer[];
	volumes: readonly BuncargoVolume[];
	runs: readonly RunEntry[];
	alive: (run: RunEntry) => boolean;
	claims: Record<string, OffsetClaim>;
	checkoutPresence: (root: string) => CheckoutPresence;
	lastActivityAt: (group: ContainerGroup) => number | undefined;
	now: number;
	idleLimitMs: number;
}

/**
 * Deleted-checkout port claims safe to drop: their directory is confirmed
 * deleted (`ENOENT`/`ENOTDIR`), and no remaining run, container or volume
 * belongs to their project. Keeping a claim while its volume still stands is
 * what lets a later `gc --yes` or `prune` attribute that volume, and keeping
 * it while a run still stands protects that run's port block.
 */
export function staleDeletedClaims(input: {
	claims: Record<string, OffsetClaim>;
	checkoutPresence: (root: string) => CheckoutPresence;
	remainingRuns: readonly Pick<RunEntry, "projectName" | "root">[];
	remainingContainers: readonly Pick<BuncargoContainer, "project" | "root">[];
	remainingVolumes: readonly Pick<BuncargoVolume, "project">[];
}): GcClaimItem[] {
	const volumeProjects = new Set(
		input.remainingVolumes.map((volume) => volume.project),
	);
	const items: GcClaimItem[] = [];

	for (const [key, claim] of Object.entries(input.claims)) {
		const stack = claimedStack(key, claim);
		if (input.checkoutPresence(stack.root) !== "deleted") continue;

		const isLeft =
			input.remainingRuns.some((run) => sameStack(run, stack)) ||
			input.remainingContainers.some(({ project, root }) =>
				sameStack({ projectName: project, root }, stack),
			) ||
			volumeProjects.has(claim.projectName);
		if (isLeft) continue;

		items.push({
			key,
			root: stack.root,
			projectName: claim.projectName,
			offset: claim.offset,
			reason: "checkout deleted",
		});
	}

	return items.sort(
		(a, b) => a.offset - b.offset || a.key.localeCompare(b.key),
	);
}

/**
 * Decide everything `buncargo gc` would stop or remove, with no side effects.
 * Mirrors the live execution order: orphaned container and integration stacks
 * first, then volumes that become unreferenced once those stacks are down,
 * then stale deleted-checkout port claims with nothing left on record.
 */
export function planGc(input: GcPlanInput): GcPlan {
	const { runs, alive, now } = input;
	const isDeleted = (root: string) =>
		input.checkoutPresence(root) === "deleted";
	const stacks: GcStackItem[] = [];
	const standing: ContainerGroup[] = [];

	for (const group of groupBuncargoContainers([...input.containers])) {
		const owner = runFor(group, runs, alive);
		const verdict = stackVerdict(group, owner, {
			alive,
			claims: input.claims,
			checkout: input.checkoutPresence(group.root),
			lastActivityAt: () => input.lastActivityAt(group),
			now,
			unownedIdleLimitMs: input.idleLimitMs,
		});
		if (verdict.kind !== "down") {
			standing.push(group);
			continue;
		}

		stacks.push({
			projectName: group.projectName,
			root: group.root,
			runtime: group.runtime,
			reason: verdict.reason,
		});
	}

	const keepsStacks = new Set<RunEntry>();
	for (const run of runs) {
		if (!run.stacks?.length) continue;
		const { verdict } = integrationStackVerdict(run, runs, {
			alive,
			checkout: input.checkoutPresence(run.root),
			now,
		});
		if (verdict.kind !== "down") {
			keepsStacks.add(run);
			continue;
		}

		for (const stack of run.stacks) {
			stacks.push({
				projectName: run.projectName,
				root: run.root,
				runtime: stack.name,
				reason: verdict.reason,
			});
		}
	}

	const remainingRuns = runs.filter(
		(run) =>
			alive(run) ||
			keepsStacks.has(run) ||
			standing.some((group) => sameStack(group, run)),
	);
	const remainingContainers = standing.flatMap((group) => group.containers);
	const volumeState = volumeStateOf(
		{
			containers: remainingContainers,
			runs: remainingRuns,
			checkouts: claimedCheckouts(input.claims, isDeleted),
		},
		isDeleted,
	);
	const volumes: GcVolumeItem[] = [];
	const remainingVolumes: BuncargoVolume[] = [];
	for (const volume of input.volumes) {
		const decision = decideVolume(volume, volumeState);
		if (!decision.propose) {
			remainingVolumes.push(volume);
			continue;
		}

		volumes.push({
			name: volume.name,
			project: volume.project ?? "",
			runtime: volume.runtime,
			root: decision.root,
			reason: decision.reason,
		});
	}

	const claims = staleDeletedClaims({
		claims: input.claims,
		checkoutPresence: input.checkoutPresence,
		remainingRuns,
		remainingContainers,
		remainingVolumes,
	});

	return { stacks, volumes, claims };
}
