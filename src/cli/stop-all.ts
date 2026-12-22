import { getErrorMessage, partition, pMap } from "hanzio";
import {
	type ContainerRuntimeAdapter,
	groupBuncargoContainers,
	isKnownStack,
	listBuncargoContainers,
	manualDownCommand,
} from "../container-runtime";
import { readAllOffsetClaims } from "../core/offset-claims";
import {
	type RemovalRecord,
	recordEvents,
	removalActor,
	removalOwner,
} from "../core/removal-log";
import { getRunsPath, type RunEntry, readAllRuns } from "../core/run-registry";
import { plural } from "../core/style";
import * as log from "./log";

/**
 * Remove every buncargo container stack this user's buncargo started.
 *
 * Backs `dev --down --all`, which has no project config in scope, so it asks
 * every runtime that is up rather than assuming the one this repo prefers.
 * `down`, not `stop`: a stopped container is still a container, and this is
 * the command people reach for to get a clean machine.
 *
 * Only stacks a run or port claim in this user's `~/.buncargo` names, the same
 * rule the sweep follows: on a daemon several users share, another user's
 * stacks are listed here too, live runs' included. Those are named with the
 * command that removes each, for whoever owns them.
 */
export async function stopAllBuncargoEnvironments(
	runtimes: ContainerRuntimeAdapter[],
): Promise<void> {
	if (runtimes.length === 0) {
		log.info("No container runtime is running. Nothing to stop.");
		return;
	}

	const groups = groupBuncargoContainers(
		await listBuncargoContainers(runtimes),
	);
	if (groups.length === 0) {
		log.info("No buncargo containers.");
		return;
	}

	// Unread, the registry would leave every stack of this user's looking like
	// another user's: say so instead of reporting a clean machine.
	let runs: RunEntry[];
	try {
		runs = await readAllRuns();
	} catch (error) {
		const reason = getErrorMessage(error);
		throw new Error(
			`Could not read ${getRunsPath()}, so nothing was removed: ${reason}. Fix or move the file, then run again.`,
		);
	}

	const claims = readAllOffsetClaims();
	const [ours, others] = partition(groups, (group) =>
		isKnownStack(group, runs, claims),
	);

	if (ours.length > 0) {
		log.info(`Removing ${plural(ours.length, "container stack")}...`);
	}

	const by = removalActor();
	const removed: RemovalRecord[] = [];
	try {
		await pMap(
			ours,
			async (group) => {
				const runtime = runtimes.find((entry) => entry.name === group.runtime);
				if (!runtime) return;

				await runtime.down({
					root: group.root,
					projectName: group.projectName,
					verbose: false,
				});

				const owner = runs.find(
					(run) =>
						run.projectName === group.projectName && run.root === group.root,
				);
				removed.push({
					kind: "containers",
					at: new Date().toISOString(),
					projectName: group.projectName,
					root: group.root,
					runtime: group.runtime,
					reason: "dev --down --all removed every stack of this user's",
					owner: removalOwner(owner),
					by,
				});
			},
			{ concurrency: 6 },
		);
	} finally {
		// Always record and report stacks that came down even if a sibling failed.
		await recordEvents(removed);
		for (const { projectName, root } of removed) {
			log.line(`  ${projectName}  ${root}`);
		}
	}

	if (others.length > 0) {
		log.warn(
			`Left ${plural(others.length, "stack")} this user's buncargo did not start (another user's, or from state that was wiped). Remove one by hand only if it is really orphaned; its volumes stay:`,
		);
		for (const group of others) {
			log.line(
				`  ${group.projectName}  ${group.root || "(no checkout recorded)"}\n    ${manualDownCommand(group)}`,
			);
		}
	}

	if (ours.length > 0) {
		log.done("All of this user's buncargo environments removed");
	} else {
		log.info("No buncargo containers of this user's.");
	}
}
