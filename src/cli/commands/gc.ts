import {
	availableContainerRuntimes,
	type ContainerRuntimeAdapter,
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
} from "../../core/offset-claims";
import { isProcessAlive } from "../../core/process/lifecycle";
import { isInteractive } from "../../core/prompt";
import { StateFileUnreadableError } from "../../core/registry-file";
import { removalActor } from "../../core/removal-log";
import { lastCheckoutCommandAt } from "../../core/run-activity";
import {
	readAllRuns,
	retireRuns,
	runLivenessAsync,
} from "../../core/run-registry";
import { getExternalStateRoot } from "../../core/state-paths";
import { plural } from "../../core/style";
import { DETACHED_IDLE_LIMIT_MS } from "../../core/watchdog-constants";
import type { BuncargoVolume } from "../../types";
import { defineCommand } from "../command-spec";
import { parseIdleDuration } from "../duration";
import type { GcJson } from "../json-documents";
import * as log from "../log";
import {
	confirmRemoval,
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
		const idle =
			values.idle === undefined ? undefined : parseIdleDuration(values.idle);
		return runGc({
			dryRun: values["dry-run"],
			yes: values.yes,
			idleMs: idle?.ms ?? DETACHED_IDLE_LIMIT_MS,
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

/** Nothing found yet, its keys in the document's order. */
function emptyDocument(dryRun: boolean): GcJson {
	return {
		dryRun,
		stacks: [],
		volumes: [],
		claims: [],
		skippedVolumes: 0,
		tempDirs: [],
		failed: [],
	};
}

async function runGc(request: GcRequest): Promise<number> {
	const claims = readClaimsOrSay();
	if (!claims) return 1;

	const runtimes = availableContainerRuntimes();
	if (runtimes.length === 0) {
		return finishGc(
			request,
			emptyDocument(request.dryRun),
			"No container runtime is running.",
		);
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
		return finishGc(
			request,
			emptyDocument(true),
			"No container runtime answered.",
		);
	}

	const runs = await readAllRuns();
	const proxy = readProxyActivity(now);
	const plan = planGc({
		containers,
		volumes,
		runs,
		alive: await runLivenessAsync(runs),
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

	return finishGc(request, {
		...emptyDocument(true),
		stacks: plan.stacks,
		volumes: plan.volumes.map((volume) => ({ ...volume, removed: false })),
		claims: plan.claims,
	});
}

async function runLiveGc(
	request: GcRequest,
	runtimes: ContainerRuntimeAdapter[],
	claimsBefore: Record<string, OffsetClaim>,
): Promise<number> {
	const document = emptyDocument(false);
	const actor = removalActor("buncargo gc");
	const swept = await sweepOrphanedContainers({
		runtimes,
		now: Date.now(),
		actor,
		unownedIdleLimitMs: request.idleMs,
	});
	for (const { projectName, root, error } of swept.failed) {
		document.failed.push({ target: `${projectName} (${root})`, error });
	}
	for (const { projectName, root, runtime, reason, volumes } of swept.swept) {
		if (!volumes) {
			document.stacks.push({ projectName, root, runtime, reason });
			continue;
		}
		for (const name of volumes) {
			document.volumes.push({
				name,
				project: projectName,
				runtime,
				root,
				reason,
				removed: true,
			});
		}
	}

	const answered = runtimes.filter((runtime) =>
		swept.answered.includes(runtime.name),
	);
	if (answered.length === 0) return finishGc(request, document);

	// `sweepOrphanedContainers` retires entries on the pass *after* their
	// containers disappear. Confirm from a fresh listing here so dead entries
	// whose stacks `gc` just downed do not block volume pruning until a second
	// `gc` run.
	if (document.stacks.length > 0) {
		const { containers, failed } = await readRuntimes(answered);
		const runs = await readAllRuns();
		const alive = await runLivenessAsync(runs);
		const retired = runs.filter(
			(run) =>
				!alive(run) &&
				(run.stacks?.length ?? 0) === 0 &&
				!containers.some(
					(container) =>
						container.project === run.projectName &&
						container.root === run.root,
				),
		);
		// A runtime that did not answer may still hold any of their containers.
		if (failed.length === 0) await retireRuns(retired).catch(() => {});
	}

	const inventory = () =>
		readVolumeReports(answered, { claims: readClaimsOrSay });
	const reports = await inventory();
	if (!reports) return 1;

	const proposed = reports.filter(
		(report) => report.verdict.kind === "orphaned",
	);
	const addVolume = (
		volume: BuncargoVolume,
		{ root, reason }: { root: string; reason: string },
		removed: boolean,
	) =>
		document.volumes.push({
			name: volume.name,
			project: volume.project ?? "",
			runtime: volume.runtime,
			root,
			reason,
			removed,
		});

	if (proposed.length > 0) {
		// Immediate volume deletion (without the 10-minute settle window) always
		// requires explicit confirmation or `--yes`, even when
		// `BUNCARGO_PRUNE_DELETED_CHECKOUTS=1` is set on the machine.
		let shouldRemove = request.yes;
		if (!shouldRemove && !request.json && isInteractive()) {
			listProposedVolumes(proposed);
			shouldRemove = await confirmRemoval(plural(proposed.length, "volume"));
		}

		if (!shouldRemove) {
			document.skippedVolumes = proposed.length;
			for (const { volume, verdict } of proposed) {
				if (verdict.kind === "orphaned") addVolume(volume, verdict, false);
			}
		} else {
			// A busy lock means a run is starting or stopping the project:
			// skipped, as the sweep and `prune` do.
			await removeListedVolumes({
				runtimes: answered,
				listed: proposed,
				inventory,
				actor: () => actor,
				onOutcome: (outcome) => {
					if (outcome.kind !== "removed" && outcome.kind !== "refused") return;
					const { volume } = outcome;
					addVolume(volume, outcome, outcome.kind === "removed");
					if (outcome.kind === "refused") {
						document.failed.push({
							target: `volume ${volume.name}`,
							error: outcome.error,
						});
					}
				},
			});
		}
	}

	const claims = readClaimsOrSay();
	if (!claims) return 1;
	const remainingRuns = await readAllRuns();
	const standing = await readRuntimes(answered, { volumes: true });
	// Nor is a claim dropped on what a runtime could not list.
	if (standing.failed.length > 0) throw standing.failed[0].error;
	const staleClaims = staleDeletedClaims({
		claims,
		checkoutPresence,
		remainingRuns,
		remainingContainers: standing.containers,
		remainingVolumes: standing.volumes,
	});
	await dropDeletedOffsetClaims(staleClaims.map((claim) => claim.key));

	// Every deleted checkout's claim that is gone: the ones the sweep settled
	// as well as those dropped after volume removal.
	const claimsAfter = readClaimsOrSay();
	if (!claimsAfter) return 1;
	const goneClaims = Object.entries(claimsBefore).filter(
		([key]) => !(key in claimsAfter),
	);
	document.claims = staleDeletedClaims({
		claims: Object.fromEntries(goneClaims),
		checkoutPresence,
		remainingRuns: [],
		remainingContainers: [],
		remainingVolumes: [],
	});

	return finishGc(request, document);
}

/**
 * Clean deleted checkouts' marked temp folders (`checkout-temp-dirs.ts`),
 * then report. Here rather than in each path, because they need no container
 * runtime: a machine with Docker stopped still sheds them. `noRuntime` says
 * why containers and volumes were not looked at.
 */
async function finishGc(
	request: GcRequest,
	document: GcJson,
	noRuntime?: string,
): Promise<number> {
	// Asked only once a folder's checkouts are all deleted.
	const liveRoot = async () => {
		const runs = await readAllRuns();
		const alive = await runLivenessAsync(runs);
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
		for (const { error, ...item } of items) {
			document.tempDirs.push(item);
			if (error !== undefined) {
				document.failed.push({ target: `temp folder ${item.path}`, error });
			}
		}
	} catch (error) {
		// An unreadable `runs.json` cannot say which runs are live: every
		// folder stays, and the run fails as an unreadable `offsets.json` does.
		if (!(error instanceof StateFileUnreadableError)) throw error;
		const message = `${error.message}. No temp folder was removed.`;
		if (!request.json) log.error(message);
		document.failed.push({ target: "temp folders", error: message });
	}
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

/** A heading and one line per item; nothing when there are none. */
function reportItems<T>(
	heading: string,
	items: readonly T[],
	line: (item: T) => string,
): void {
	if (items.length === 0) return;
	log.info(`${heading}:`);
	for (const item of items) log.line(`  ${line(item)}`);
}

function reportGc(document: GcJson, json: boolean): void {
	if (json) {
		log.line(JSON.stringify(document, null, 2));
		return;
	}

	const { dryRun, stacks, volumes, claims, skippedVolumes, tempDirs, failed } =
		document;
	const listedVolumes = volumes.filter((volume) => dryRun || volume.removed);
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

	const stopped = dryRun ? "Would stop" : "Stopped";
	const removed = dryRun ? "Would remove" : "Removed";
	const pruned = dryRun ? "Would prune" : "Pruned";
	reportItems(
		`${stopped} ${plural(stacks.length, "orphaned stack")}`,
		stacks,
		(stack) =>
			`${stack.projectName}  (${stack.root}, ${stack.runtime}: ${stack.reason})`,
	);
	reportItems(
		`${removed} ${plural(listedVolumes.length, "volume")} of deleted checkouts`,
		listedVolumes,
		(volume) => `${volume.name}  (${volume.project}: ${volume.reason})`,
	);
	reportItems(
		`${pruned} ${plural(claims.length, "stale port claim")}`,
		claims,
		(claim) =>
			`offset ${claim.offset}  ${claim.root} (${claim.projectName}: ${claim.reason})`,
	);
	const listedTempDirs = tempDirs.filter((dir) => dryRun || dir.removed);
	reportItems(
		`${removed} ${plural(listedTempDirs.length, "temp folder")} of deleted checkouts`,
		listedTempDirs,
		(dir) => `${dir.path}  (${dir.owner}: ${dir.root})`,
	);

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
