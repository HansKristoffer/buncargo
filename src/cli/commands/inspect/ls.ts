import { getErrorMessage } from "hanzio";
import {
	foreignStackOf,
	isContainerUp,
	type SweepResult,
	sweepOrphanedContainers,
} from "../../../container-runtime";
import { readProxyActivity } from "../../../core/hosts/proxy-activity";
import {
	sweepTailscaleServe,
	tailscaleServeDeps,
} from "../../../core/hosts/tailscale-serve";
import {
	describeRunStop,
	readRunStops,
	recentRunStops,
} from "../../../core/removal-log";
import {
	describeIdleState,
	readIdleState,
	readRunConnections,
} from "../../../core/run-limits";
import {
	getRunsPath,
	holdExpiry,
	newestLifecycleFirst,
	type RunEntry,
	runPhase,
} from "../../../core/run-registry";
import { WATCHDOG_OWNER_DEAD_GRACE_MS } from "../../../core/watchdog-constants";
import { describeSwept } from "../../../core/watchdog-loop";
import { BASE_EXITS, defineCommand } from "../../command-spec";
import type { LsJson } from "../../json-documents";
import * as log from "../../log";

/**
 * "released; held, 2m left": how the containers of a run no live session
 * speaks for wait, and for how long. A crashed run's grace shows the same way.
 */
export function describeFinishedRun(run: RunEntry, now: number): string {
	const ended = runPhase(run, false) === "released" ? "released" : "owner gone";
	const expiry = holdExpiry(run, WATCHDOG_OWNER_DEAD_GRACE_MS);
	if (!expiry) {
		const kept = run.hold.kind === "checkout";
		return kept ? `${ended}; held until this checkout is removed` : ended;
	}
	const left = expiry.endedAt + expiry.holdMs - now;
	if (left <= 0) return `${ended}; held, removal due`;
	return `${ended}; held, ${Math.ceil(left / 60_000)}m left`;
}

/** Build the structured `buncargo ls --json` document from a {@link SweepResult}. */
export function buildLsJson(
	result: SweepResult,
	options: {
		now: number;
		proxy: ReturnType<typeof readProxyActivity>;
		connections: Awaited<ReturnType<typeof readRunConnections>>;
		recentStops: ReturnType<typeof recentRunStops>;
	},
): LsJson {
	const { now, proxy, connections } = options;
	const environments: LsJson["environments"] = [];
	for (const group of result.remaining) {
		const first = group.containers[0];
		if (!first) continue;
		// The registry says who each stack belongs to, which the labels cannot:
		// whether a run is still using it, or it is only being held for the next.
		const owners = result.runs.filter(
			(run) => run.projectName === group.projectName && run.root === group.root,
		);
		const live = owners.find((run) => result.liveSessions.has(run.sessionId));
		const [newest] = owners.sort(newestLifecycleFirst);

		let runInfo: LsJson["environments"][number]["run"] = null;
		if (live) {
			const idle = describeIdleState(
				readIdleState(live, proxy, connections),
				now,
			);
			runInfo = {
				state: "active",
				pid: live.pid,
				sessionId: live.sessionId,
				idle: idle ?? null,
			};
		} else if (newest) {
			const phase = runPhase(newest, false);
			runInfo = {
				state: phase === "released" ? "released" : "owner-gone",
				sessionId: newest.sessionId,
				description: describeFinishedRun(newest, now),
			};
		}

		const foreign = foreignStackOf(result, group);
		environments.push({
			projectName: group.projectName,
			root: group.root,
			worktree: first.worktree || null,
			runtime: group.runtime,
			run: runInfo,
			foreign: foreign
				? { reason: foreign.reason, command: foreign.command }
				: null,
			containers: group.containers.map((item) => ({
				service: item.service || item.name,
				name: item.name,
				status: item.status,
				ports: item.ports,
				up: isContainerUp(item),
			})),
		});
	}

	return {
		version: 1,
		answered: [...result.answered],
		environments,
		swept: result.swept.map((stack) => ({
			projectName: stack.projectName,
			root: stack.root,
			runtime: stack.runtime,
			reason: stack.reason,
			description: describeSwept(stack),
		})),
		recentStops: options.recentStops.map((record) => ({
			...record,
			description: describeRunStop(record),
		})),
		failed: result.failed.map((failure) => ({
			projectName: failure.projectName,
			error: failure.error,
		})),
	};
}

async function ls(json: boolean): Promise<void> {
	// Tailscale Serve entries of runs that ended: one file read when there are none.
	const serve = await sweepTailscaleServe(tailscaleServeDeps());
	if (!json) {
		for (const line of serve.removed) log.info(line);
		for (const line of serve.failures) log.warn(line);
	}

	// Sweep first, so what is listed is what is actually still in use. The
	// sweep lists every runtime anyway, so its listing is the one shown: no
	// probing beforehand and no second listing after.
	let result: SweepResult;
	try {
		result = await sweepOrphanedContainers();
	} catch (error) {
		log.fail(`Could not read ${getRunsPath()}: ${getErrorMessage(error)}`);
	}
	if (result.answered.length === 0) {
		log.fail(
			"No container runtime is running. Start Docker or Apple container and try again.",
		);
	}

	const now = Date.now();
	// An idle limit is only shown beside a stack.
	const limited =
		result.remaining.length > 0
			? result.runs.filter((run) => result.liveSessions.has(run.sessionId))
			: [];
	const document = buildLsJson(result, {
		now,
		proxy: readProxyActivity(now),
		connections: await readRunConnections(limited, now),
		recentStops: recentRunStops(readRunStops(), result.runs, now),
	});
	if (json) log.line(JSON.stringify(document, null, 2));
	else printEnvironments(document);
}

function printEnvironments(document: LsJson): void {
	const { answered, environments, swept, recentStops, failed } = document;
	for (const stack of swept) log.info(stack.description);
	for (const stop of recentStops) log.info(stop.description);
	for (const { projectName, error } of failed) {
		log.warn(`Could not remove ${projectName}: ${error}`);
	}

	if (environments.length === 0) {
		log.info("No buncargo environments found.");
		return;
	}

	for (const { run, foreign, containers, ...stack } of environments) {
		log.line(stack.projectName);
		log.line(`  root: ${stack.root || "(unknown)"}`);
		if (stack.worktree) log.line(`  worktree: ${stack.worktree}`);
		if (answered.length > 1) log.line(`  runtime: ${stack.runtime}`);

		if (run?.state === "active") {
			const limit = run.idle ? `; ${run.idle}` : "";
			log.line(`  run: active, pid ${run.pid}${limit}`);
		} else if (run) {
			log.line(`  run: ${run.description}`);
		}
		if (foreign) {
			log.line(`  owner: not this user's (${foreign.reason})`);
			log.line(`  remove by hand: ${foreign.command}`);
		}

		const up = containers.filter((item) => item.up);
		log.line(`  containers: ${up.length}/${containers.length} up`);
		for (const item of containers) {
			log.line(`    ${item.service}  ${item.status}  ${item.ports}`);
		}
		log.line();
	}

	// On a daemon several users share, the stack of another user's run looks
	// unowned from here, however alive it is.
	if (environments.some((stack) => stack.foreign)) {
		log.hint(
			"Stacks marked \"not this user's\" belong to another user's buncargo, or to buncargo state that was wiped, so the sweep leaves them alone. If one really is orphaned, remove it with the command shown; its volumes stay.",
		);
	}
}

export const lsCommand = defineCommand({
	spec: {
		name: "ls",
		summary: "List every buncargo environment on this machine",
		flags: {
			json: { kind: "boolean", description: "One JSON document on stdout" },
		},
	},
	exits: BASE_EXITS,
	json: "LsJson (--json)",
	run: async ({ values }) => {
		await ls(values.json);
		return 0;
	},
});
