import {
	availableContainerRuntimes,
	type ContainerRuntimeAdapter,
	type GcClaimItem,
	type GcStackItem,
	listVolumesOf,
	planGc,
	readRuntimes,
	readVolumeReports,
	removeListedVolumes,
	stackLastActivityAt,
	staleDeletedClaims,
	sweepOrphanedContainers,
} from "../../container-runtime";
import { canonicalCheckoutPath } from "../../core/canonical-path";
import { checkoutPresence } from "../../core/checkout-presence";
import {
	cleanCheckoutTempDirs,
	socketListening,
	systemTempParents,
} from "../../core/checkout-temp-dirs";
import { readProxyActivity } from "../../core/hosts/proxy-activity";
import {
	dropDeletedOffsetClaims,
	type OffsetClaim,
	offsetClaimRoot,
} from "../../core/offset-claims";
import { isProcessAlive } from "../../core/process/lifecycle";
import { isInteractive } from "../../core/prompt";
import { StateFileUnreadableError } from "../../core/registry-file";
import { removalActor } from "../../core/removal-log";
import { lastCheckoutCommandAt } from "../../core/run-activity";
import type { RunEntry } from "../../core/run-registry";
import {
	readAllRuns,
	retireRuns,
	runLivenessAsync,
} from "../../core/run-registry";
import { getExternalStateRoot } from "../../core/state-paths";
import { plural } from "../../core/style";
import { DETACHED_IDLE_LIMIT_MS } from "../../core/watchdog-constants";
import { defineCommand } from "../command-spec";
import { parseIdleDuration } from "../duration";
import type { GcJson } from "../json-documents";
import * as log from "../log";
import {
	confirmVolumeRemoval,
	listProposedVolumes,
	readClaimsOrSay,
} from "../volume-removal";

export const gcCommand = defineCommand({
	spec: {
		name: "gc",
		summary:
			"Stop orphaned stacks, prune deleted checkouts' volumes and temp folders, and drop stale port claims",
		flags: {
			"dry-run": {
				kind: "boolean",
				description: "List what would be stopped or removed and stop",
			},
			yes: {
				kind: "boolean",
				description:
					"Remove deleted checkouts' volumes without prompting (for scripts and cron)",
			},
			idle: {
				kind: "string",
				value: "<duration>",
				description:
					"Stop unowned stacks idle at least this long, e.g. 2h, 30m, 1d (default: 2h)",
				validate: (value: string) =>
					parseIdleDuration(value) === undefined
						? `--idle takes a duration such as 2h, 30m or 1d (a bare number is days): got "${value}".`
						: undefined,
			},
			json: {
				kind: "boolean",
				description: "One JSON document on stdout",
			},
		},
		examples: [
			{
				command: "bunx buncargo gc --dry-run",
				description:
					"Preview orphaned stacks, deleted-checkout volumes and stale claims",
			},
			{
				command: "bunx buncargo gc --yes",
				description:
					"Stop orphaned stacks, remove deleted checkouts' volumes and prune stale claims (for cron)",
			},
		],
	},
	exits: {
		0: "cleaned, listed (--dry-run), or nothing to clean",
		1: "a removal failed, offsets.json or runs.json is unreadable, or bad arguments",
	},
	json: "GcJson (--json)",
	run: ({ values }) => {
		const parsedIdle =
			values.idle !== undefined ? parseIdleDuration(values.idle) : undefined;
		const idleMs = parsedIdle ? parsedIdle.ms : DETACHED_IDLE_LIMIT_MS;
		return runGc({
			dryRun: values["dry-run"],
			yes: values.yes,
			idleMs,
			json: values.json,
		});
	},
});

interface GcRequest {
	dryRun: boolean;
	yes: boolean;
	idleMs: number;
	json: boolean;
}

/** A `GcJson` with nothing in it but `found`, its keys in the document's order. */
function gcDocument(
	dryRun: boolean,
	found: Partial<Omit<GcJson, "dryRun">> = {},
): GcJson {
	return {
		dryRun,
		stacks: [],
		volumes: [],
		claims: [],
		skippedVolumes: 0,
		tempDirs: [],
		failed: [],
		...found,
	};
}

async function runGc(request: GcRequest): Promise<number> {
	const claims = readClaimsOrSay();
	if (!claims) return 1;

	const runtimes = availableContainerRuntimes();
	if (runtimes.length === 0) {
		return finishGc(request, gcDocument(request.dryRun), {
			noRuntime: "No container runtime is running.",
		});
	}

	if (request.dryRun) return runDryGc(request, runtimes, claims);
	return runLiveGc(request, runtimes, claims);
}

async function runDryGc(
	request: GcRequest,
	runtimes: readonly ContainerRuntimeAdapter[],
	claims: Record<string, OffsetClaim>,
): Promise<number> {
	const now = Date.now();
	const { answered, containers, volumes } = await readRuntimes(runtimes, {
		volumes: true,
	});
	if (answered.length === 0) {
		return finishGc(request, gcDocument(true), {
			noRuntime: "No container runtime answered.",
		});
	}

	const runs = await readAllRuns();
	const alive = await runLivenessAsync(runs);
	const proxy = readProxyActivity(now);
	const plan = planGc({
		containers,
		volumes,
		runs,
		alive,
		claims,
		checkoutPresence,
		lastActivityAt: (group) =>
			stackLastActivityAt(
				group,
				claims,
				proxy,
				lastCheckoutCommandAt(group.root),
			),
		now,
		idleLimitMs: request.idleMs,
	});

	const document = gcDocument(true, {
		stacks: plan.stacks,
		volumes: plan.volumes.map((volume) => ({ ...volume, removed: false })),
		claims: plan.claims,
	});
	return finishGc(request, document, { seen: { runs, alive } });
}

async function runLiveGc(
	request: GcRequest,
	runtimes: ContainerRuntimeAdapter[],
	claimsBefore: Record<string, OffsetClaim>,
): Promise<number> {
	const now = Date.now();
	const actor = removalActor("buncargo gc");
	const swept = await sweepOrphanedContainers({
		runtimes,
		now,
		actor,
		unownedIdleLimitMs: request.idleMs,
	});
	const answered = runtimes.filter((runtime) =>
		swept.answered.includes(runtime.name),
	);
	const failed: GcJson["failed"] = swept.failed.map((item) => ({
		target: `${item.projectName} (${item.root})`,
		error: item.error,
	}));
	const stacks: GcStackItem[] = [];
	const volumeResults: GcJson["volumes"] = [];
	for (const item of swept.swept) {
		if (item.volumes) {
			for (const name of item.volumes) {
				volumeResults.push({
					name,
					project: item.projectName,
					runtime: item.runtime,
					root: item.root,
					reason: item.reason,
					removed: true,
				});
			}
			continue;
		}
		stacks.push({
			projectName: item.projectName,
			root: item.root,
			runtime: item.runtime,
			reason: item.reason,
		});
	}

	if (answered.length === 0) {
		const document = gcDocument(false, {
			stacks,
			volumes: volumeResults,
			failed,
		});
		return finishGc(request, document);
	}

	// `sweepOrphanedContainers` retires entries on the pass *after* their
	// containers disappear. Confirm from a fresh listing here so dead entries
	// whose stacks `gc` just downed do not block volume pruning until a second
	// `gc` run.
	let seen: RunsSeen | undefined;
	if (stacks.length > 0) {
		const postSweepContainers = (await readRuntimes(answered)).containers;
		const postSweepRuns = await readAllRuns();
		const postSweepAlive = await runLivenessAsync(postSweepRuns);
		seen = { runs: postSweepRuns, alive: postSweepAlive };
		const retired = postSweepRuns.filter(
			(run) =>
				!postSweepAlive(run) &&
				(run.stacks?.length ?? 0) === 0 &&
				!postSweepContainers.some(
					(container) =>
						container.project === run.projectName &&
						container.root === run.root,
				),
		);
		await retireRuns(retired).catch(() => {});
	}

	const volumeInventory = () =>
		readVolumeReports(answered, { claims: readClaimsOrSay });

	const reports = await volumeInventory();
	if (!reports) return 1;

	const proposed = reports.filter(
		(report) => report.verdict.kind === "orphaned",
	);
	let skippedVolumes = 0;

	if (proposed.length > 0) {
		// Immediate volume deletion (without the 10-minute settle window) always
		// requires explicit confirmation or `--yes`, even when
		// `BUNCARGO_PRUNE_DELETED_CHECKOUTS=1` is set on the machine.
		let shouldRemove = request.yes;
		const canPrompt = !shouldRemove && !request.json && isInteractive();
		if (canPrompt) {
			listProposedVolumes(proposed);
			shouldRemove = await confirmVolumeRemoval(proposed);
		}

		if (!shouldRemove) {
			skippedVolumes = proposed.length;
			for (const { volume, verdict } of proposed) {
				if (verdict.kind !== "orphaned") continue;
				volumeResults.push({
					name: volume.name,
					project: volume.project ?? "",
					runtime: volume.runtime,
					root: verdict.root,
					reason: verdict.reason,
					removed: false,
				});
			}
		} else {
			// A busy lock means a run is starting or stopping the project:
			// skipped, as the sweep and `prune` do.
			await removeListedVolumes({
				runtimes: answered,
				listed: proposed,
				inventory: volumeInventory,
				actor: () => actor,
				onOutcome: (outcome) => {
					if (outcome.kind !== "removed" && outcome.kind !== "refused") return;
					const { volume, root, reason } = outcome;
					if (outcome.kind === "refused") {
						failed.push({
							target: `volume ${volume.name}`,
							error: outcome.error,
						});
					}
					volumeResults.push({
						name: volume.name,
						project: volume.project ?? "",
						runtime: volume.runtime,
						root,
						reason,
						removed: outcome.kind === "removed",
					});
				},
			});
		}
	}

	const freshClaims = readClaimsOrSay();
	if (!freshClaims) return 1;
	const freshRuns = await readAllRuns();
	const freshContainers = (await readRuntimes(answered)).containers;
	const freshVolumes = await listVolumesOf(answered);
	const staleClaims: GcClaimItem[] = staleDeletedClaims({
		claims: freshClaims,
		checkoutPresence,
		remainingRuns: freshRuns,
		remainingContainers: freshContainers,
		remainingVolumes: freshVolumes,
	});
	await dropDeletedOffsetClaims(staleClaims.map((claim) => claim.key));

	// Include deleted claims settled during the sweep pass as well as those
	// dropped after volume removal.
	const claimsAfter = readClaimsOrSay();
	if (!claimsAfter) return 1;
	const prunedClaims: GcClaimItem[] = Object.entries(claimsBefore)
		.filter(([key, claim]) => {
			if (key in claimsAfter) return false;
			return checkoutPresence(offsetClaimRoot(key, claim)) === "deleted";
		})
		.map(([key, claim]) => ({
			key,
			root: offsetClaimRoot(key, claim),
			projectName: claim.projectName,
			offset: claim.offset,
			reason: "checkout deleted",
		}))
		.sort((a, b) => a.offset - b.offset || a.key.localeCompare(b.key));

	const document = gcDocument(false, {
		stacks,
		volumes: volumeResults,
		claims: prunedClaims,
		skippedVolumes,
		failed,
	});
	return finishGc(request, document, { seen: seen ?? { runs: freshRuns } });
}

/** The runs `gc` read, and which of them are live when it asked. */
interface RunsSeen {
	runs: readonly RunEntry[];
	alive?: (run: RunEntry) => boolean;
}

/**
 * Clean deleted checkouts' marked temp folders (`checkout-temp-dirs.ts`),
 * then report. Here rather than in each path, because they need no container
 * runtime: a machine with Docker stopped still sheds them. `seen` is what
 * the path already read of the runs; without it they are read only once a
 * folder's checkouts are all deleted.
 */
async function finishGc(
	request: GcRequest,
	document: GcJson,
	context: { noRuntime?: string; seen?: RunsSeen } = {},
): Promise<number> {
	const liveRoot = async () => {
		const runs = context.seen?.runs ?? (await readAllRuns());
		const alive = context.seen?.alive ?? (await runLivenessAsync(runs));
		// Through symlinks (macOS `/var` is `/private/var`), as runs are matched.
		const liveRoots = new Set(
			runs.filter(alive).map((run) => canonicalCheckoutPath(run.root)),
		);
		return (root: string) => liveRoots.has(canonicalCheckoutPath(root));
	};
	try {
		const items = await cleanCheckoutTempDirs({
			dryRun: request.dryRun,
			tempParents: [...systemTempParents(), getExternalStateRoot()],
			checkoutPresence,
			liveRoot,
			probes: { isAlive: isProcessAlive, listening: socketListening },
		});
		for (const item of items) {
			if (item.error !== undefined) {
				document.failed.push({
					target: `temp folder ${item.path}`,
					error: item.error,
				});
			}
			document.tempDirs.push({
				path: item.path,
				owner: item.owner,
				root: item.root,
				reason: item.reason,
				removed: item.removed,
			});
		}
	} catch (error) {
		// An unreadable `runs.json` cannot say which runs are live: every
		// folder stays, and the run fails as an unreadable `offsets.json` does.
		if (!(error instanceof StateFileUnreadableError)) throw error;
		const message = `${error.message}. No temp folder was removed.`;
		if (!request.json) log.error(message);
		document.failed.push({ target: "temp folders", error: message });
	}
	const { noRuntime } = context;
	if (noRuntime !== undefined && !request.json) {
		if (document.tempDirs.length === 0 && document.failed.length === 0) {
			log.info(`${noRuntime} Nothing to clean.`);
			return 0;
		}
		log.info(`${noRuntime} Containers and volumes were not looked at.`);
	}
	reportGc(document, request.json);
	return document.failed.length > 0 ? 1 : 0;
}

function reportGc(document: GcJson, json: boolean): void {
	if (json) {
		log.line(JSON.stringify(document, null, 2));
		return;
	}

	const { dryRun, stacks, volumes, claims, skippedVolumes, tempDirs, failed } =
		document;
	const removedVolumes = volumes.filter((volume) => volume.removed);
	const listedVolumes = dryRun ? volumes : removedVolumes;
	const nothingToReport =
		stacks.length === 0 &&
		listedVolumes.length === 0 &&
		claims.length === 0 &&
		tempDirs.length === 0 &&
		skippedVolumes === 0 &&
		failed.length === 0;

	if (nothingToReport) {
		log.info("Nothing to clean.");
		return;
	}

	const verb = dryRun ? "Would stop" : "Stopped";
	if (stacks.length > 0) {
		log.info(`${verb} ${plural(stacks.length, "orphaned stack")}:`);
		for (const stack of stacks) {
			log.line(
				`  ${stack.projectName}  (${stack.root}, ${stack.runtime}: ${stack.reason})`,
			);
		}
	}

	const volumeVerb = dryRun ? "Would remove" : "Removed";
	if (listedVolumes.length > 0) {
		log.info(
			`${volumeVerb} ${plural(listedVolumes.length, "volume")} of deleted checkouts:`,
		);
		for (const volume of listedVolumes) {
			log.line(`  ${volume.name}  (${volume.project}: ${volume.reason})`);
		}
	}

	const claimVerb = dryRun ? "Would prune" : "Pruned";
	if (claims.length > 0) {
		log.info(`${claimVerb} ${plural(claims.length, "stale port claim")}:`);
		for (const claim of claims) {
			log.line(
				`  offset ${claim.offset}  ${claim.root} (${claim.projectName}: ${claim.reason})`,
			);
		}
	}

	const listedTempDirs = dryRun
		? tempDirs
		: tempDirs.filter((dir) => dir.removed);
	if (listedTempDirs.length > 0) {
		log.info(
			`${volumeVerb} ${plural(listedTempDirs.length, "temp folder")} of deleted checkouts:`,
		);
		for (const dir of listedTempDirs) {
			log.line(`  ${dir.path}  (${dir.owner}: ${dir.root})`);
		}
	}

	if (skippedVolumes > 0) {
		log.hint(
			`Kept ${plural(skippedVolumes, "volume")} of deleted checkouts without confirmation; pass --yes to remove them.`,
		);
	}
	for (const failure of failed) {
		log.warn(`Could not clean ${failure.target}: ${failure.error}`);
	}
	if (dryRun) {
		log.hint("Run without --dry-run (and --yes for volumes) to apply.");
	}
}
