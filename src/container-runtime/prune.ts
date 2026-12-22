/**
 * `buncargo prune`: the volumes nothing is using any more.
 *
 * Deliberately separate from the sweep, and deliberately interactive. The
 * sweep removes containers, which cost nothing to recreate; a volume is the
 * database. Nothing may delete one on a heuristic, so this only ever proposes
 * and the person decides.
 *
 * What it can know is narrow. A volume carries Compose's project label and
 * nothing else. buncargo cannot add a label of its own, because Compose
 * compares a volume against the file and offers to recreate it, which is the
 * data loss this exists to prevent. So the checkout a volume belongs to is
 * known only from this user's port claims, and a volume is proposed only when
 * a claim names its project and that checkout is confirmed deleted
 * ({@link decideVolume}).
 */

import { pMap } from "hanzio";
import { checkoutDeleted } from "../core/checkout-presence";
import { FileLockTimeoutError } from "../core/file-lock";
import { type OffsetClaim, offsetClaimRoot } from "../core/offset-claims";
import { type RemovalActor, recordEvents } from "../core/removal-log";
import { type RunEntry, readAllRuns } from "../core/run-registry";
import type { BuncargoContainer, BuncargoVolume } from "../types";
import { listVolumesOf, readRuntimes } from "./containers";
import type { StackId } from "./foreign-stack";
import { withProjectLifecycleLock } from "./project-lock";
import type { ContainerRuntimeAdapter } from "./types";
import {
	type ClaimedCheckout,
	decideVolume,
	type VolumeState,
} from "./volume-decision";

type VolumeVerdict =
	/** Kept: something refers to its project, or nothing shows its checkout is gone. */
	| { kind: "in-use"; reason: string }
	/** Its checkout, at `root`, was deleted, and nothing else refers to its project. */
	| { kind: "orphaned"; reason: string; root: string }
	/** The runtime does not say which project it belongs to. */
	| { kind: "unattributed"; reason: string };

export interface VolumeReport {
	volume: BuncargoVolume;
	verdict: VolumeVerdict;
}

/** What a volume is decided against ({@link volumeStateOf}). */
interface VolumeEvidence {
	containers: readonly Pick<BuncargoContainer, "project">[];
	runs: readonly Pick<RunEntry, "projectName" | "root">[];
	/** The checkouts this user's port claims name ({@link claimedCheckouts}). */
	checkouts: readonly ClaimedCheckout[];
	/** Only volumes of checkouts deleted this long ago (`prune --older-than`). */
	deletedFor?: VolumeState["deletedFor"];
}

export interface PruneInput extends VolumeEvidence {
	volumes: readonly BuncargoVolume[];
}

/** The {@link VolumeState} every volume decision reads, from what was listed. */
export function volumeStateOf(
	evidence: VolumeEvidence,
	isDeleted: (root: string) => boolean = checkoutDeleted,
): VolumeState {
	return {
		containerProjects: new Set(
			evidence.containers.map((container) => container.project),
		),
		runs: evidence.runs.map((run) => ({
			projectName: run.projectName,
			root: run.root,
			deleted: isDeleted(run.root),
		})),
		checkouts: evidence.checkouts,
		deletedFor: evidence.deletedFor,
	};
}

/**
 * Classify every volume by {@link decideVolume}. Pure, so the rule is
 * testable without a daemon.
 */
export function planVolumePrune(input: PruneInput): VolumeReport[] {
	const state = volumeStateOf(input);

	return input.volumes.map((volume): VolumeReport => {
		const decision = decideVolume(volume, state);

		if (decision.propose) {
			return {
				volume,
				verdict: {
					kind: "orphaned",
					reason: decision.reason,
					root: decision.root,
				},
			};
		}

		const kind = volume.project ? "in-use" : "unattributed";
		return { volume, verdict: { kind, reason: decision.reason } };
	});
}

export function orphanedVolumes(
	reports: readonly VolumeReport[],
): BuncargoVolume[] {
	return reports
		.filter((report) => report.verdict.kind === "orphaned")
		.map((report) => report.volume);
}

/** The stack a port claim names: its project, at its checkout. */
export function claimedStack(key: string, claim: OffsetClaim): StackId {
	return {
		projectName: claim.projectName,
		root: offsetClaimRoot(key, claim),
	};
}

/** The checkout each claim names, and whether it is confirmed deleted. */
export function claimedCheckouts(
	claims: Record<string, OffsetClaim>,
	isDeleted: (root: string) => boolean = checkoutDeleted,
): ClaimedCheckout[] {
	return Object.entries(claims).map(([key, claim]) => {
		const stack = claimedStack(key, claim);
		return {
			...stack,
			deleted: isDeleted(stack.root),
			deletedSeenAt: claim.deletedSeenAt,
		};
	});
}

/**
 * Every volume of `runtimes`, decided against what is standing now: the
 * containers and runs the caller already read, else a fresh listing and
 * `runs.json`, and the claims read last, after the listings. A runtime whose
 * containers could not be listed reports none of its volumes: a daemon that
 * did not answer never makes a project look container-less. Undefined when
 * `claims` could not be read.
 */
export async function readVolumeReports(
	runtimes: readonly ContainerRuntimeAdapter[],
	evidence: {
		claims: () => Record<string, OffsetClaim> | undefined;
		containers?: readonly BuncargoContainer[];
		runs?: readonly RunEntry[];
		deletedFor?: VolumeState["deletedFor"];
	},
): Promise<VolumeReport[] | undefined> {
	const [volumes, { containers, failed }, runs] = await Promise.all([
		listVolumesOf(runtimes),
		evidence.containers
			? { containers: evidence.containers, failed: [] }
			: readRuntimes(runtimes),
		evidence.runs ?? readAllRuns(),
	]);
	const claims = evidence.claims();
	if (!claims) return undefined;

	const unanswered = new Set(failed.map(({ runtime }) => runtime.name));
	return planVolumePrune({
		volumes: volumes.filter((volume) => !unanswered.has(volume.runtime)),
		containers,
		runs,
		checkouts: claimedCheckouts(claims),
		deletedFor: evidence.deletedFor,
	});
}

/**
 * Remove volumes of one project from one runtime, and record the ones removed
 * in the removal log. The one call that deletes a volume by name: `prune`,
 * `gc` and the sweep's opt-in settling all come here, after deciding.
 */
export async function removeVolumesOf(
	runtime: ContainerRuntimeAdapter,
	names: string[],
	record: { projectName: string; root: string; actor: () => RemovalActor },
): Promise<{ removed: string[]; refused: { name: string; error: string }[] }> {
	const refused = await runtime.removeVolumes(names);
	const removed = names.filter(
		(name) => !refused.some((entry) => entry.name === name),
	);

	if (removed.length > 0) {
		await recordEvents([
			{
				kind: "volumes",
				at: new Date().toISOString(),
				projectName: record.projectName,
				root: record.root,
				runtime: runtime.name,
				reason: `checkout deleted, removed volumes ${removed.join(", ")}`,
				volumes: removed,
				by: record.actor(),
			},
		]);
	}
	return { removed, refused };
}

/** What happened to a listed volume when its removal came. */
export type ListedVolumeOutcome =
	/** Decided again and no longer proposed. */
	| { kind: "kept"; volume: BuncargoVolume; reason: string }
	/** A run is starting or stopping the project: none of its volumes were touched. */
	| { kind: "busy"; project: string }
	| { kind: "removed"; volume: BuncargoVolume; root: string; reason: string }
	| {
			kind: "refused";
			volume: BuncargoVolume;
			root: string;
			reason: string;
			error: string;
	  };

/**
 * Remove the volumes a person confirmed from a listing, one project at a
 * time: under the lifecycle lock of the deleted checkout they were proposed
 * for, and decided again from a fresh `inventory`. Since the listing, a
 * checkout may have claimed the project, a run may have started, the
 * directory may be back. Only what was listed, and is still proposed, is
 * removed. An `inventory` that cannot be read (undefined) removes nothing.
 */
export async function removeListedVolumes(input: {
	runtimes: readonly ContainerRuntimeAdapter[];
	listed: readonly VolumeReport[];
	inventory: () => Promise<VolumeReport[] | undefined>;
	actor: () => RemovalActor;
	onOutcome: (outcome: ListedVolumeOutcome) => void;
}): Promise<void> {
	const { runtimes, inventory, actor, onOutcome } = input;
	const listed = input.listed.flatMap(({ volume, verdict }) =>
		verdict.kind === "orphaned" && volume.project
			? [{ volume, project: volume.project, verdict }]
			: [],
	);

	const projects = [...new Set(listed.map((entry) => entry.project))];
	await pMap(
		projects,
		async (project) => {
			const ofProject = listed.filter((entry) => entry.project === project);
			const [{ verdict: first }] = ofProject;
			try {
				await withProjectLifecycleLock(
					project,
					first.root,
					async () => {
						const fresh = await inventory();
						if (!fresh) return;

						for (const runtime of runtimes) {
							const confirmed = ofProject.filter(({ volume }) => {
								if (volume.runtime !== runtime.name) return false;

								const now = fresh.find(
									(report) =>
										report.volume.name === volume.name &&
										report.volume.runtime === volume.runtime,
								);
								if (now?.verdict.kind === "orphaned") return true;
								if (now) {
									onOutcome({
										kind: "kept",
										volume,
										reason: now.verdict.reason,
									});
								}
								return false;
							});
							if (confirmed.length === 0) continue;

							const { refused } = await removeVolumesOf(
								runtime,
								confirmed.map(({ volume }) => volume.name),
								{ projectName: project, root: first.root, actor },
							);
							for (const { volume, verdict } of confirmed) {
								const error = refused.find(
									(entry) => entry.name === volume.name,
								)?.error;
								const done = {
									volume,
									root: verdict.root,
									reason: verdict.reason,
								};
								onOutcome(
									error === undefined
										? { kind: "removed", ...done }
										: { kind: "refused", ...done, error },
								);
							}
						}
					},
					{ timeoutMs: 0 },
				);
			} catch (error) {
				if (!(error instanceof FileLockTimeoutError)) throw error;
				onOutcome({ kind: "busy", project });
			}
		},
		{ concurrency: 6 },
	);
}
