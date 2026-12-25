import { detachedLogPath } from "../core/process/app-logs";
import { findRunsByRoot, type RunEntry } from "../core/run-registry";
import {
	REGISTRY_FALLBACK_MS,
	watchCheckoutRuns,
} from "../core/run-registry-watch";
import { cliName } from "../core/runtime-flags";
import {
	RESTART_EXIT,
	restartAppsInRun,
	restartExit,
} from "./commands/restart";
import { healthVerdict, pollRuns, seedWaitVerdict } from "./commands/wait";
import {
	DETACH_TIMEOUT_SECONDS,
	detachedFieldsFromRun,
	OUTCOME_EXIT,
	printFailure,
	readDetachedReport,
	seedFailure,
	warmWaitState,
} from "./dev-detach";
import type { DevArgs } from "./dev-flags";
import type { DetachedResultJson } from "./json-documents";
import * as log from "./log";
import type { StartPlan } from "./profile-compat";
import { describeAppFailure, type RunFailure } from "./run-failure";

/** A failure that is only its cause: no step's output, nothing to run next. */
export function plainFailure(
	cause: string,
	hints: readonly string[] = [],
): RunFailure {
	return { cause, output: [], hints, next: [] };
}

export interface LiveStart {
	run: RunEntry;
	targetApps: readonly string[];
	json: boolean;
	wait?: number;
	waitSeed?: boolean;
	warm?: "all" | "requested";
}

/** Start only missing or down apps. An existing "starting" row still needs a wait. */
export async function startInLiveRun(input: LiveStart) {
	const { run, targetApps, wait, json } = input;
	const running = new Set(
		run.apps
			.filter(
				(app) => app.status === "starting" || healthVerdict(app) === "ready",
			)
			.map((app) => app.name),
	);
	const started = await restartAppsInRun({
		root: run.root,
		session: run.sessionId,
		names: targetApps.filter((name) => !running.has(name)),
		json,
		wait,
		warmed: input.warm !== undefined,
		runs: [run],
	});

	// Restart waits cover the new processes and their seed reruns. Check
	// the entire selection against one final snapshot on the same budget.
	const sameRun = (entry: RunEntry) => entry.sessionId === run.sessionId;
	let latest: RunEntry | undefined;
	let exitCode = started.exitCode;
	const failures: RunFailure[] = [];
	if (exitCode === RESTART_EXIT.ok && wait !== undefined) {
		const watch = watchCheckoutRuns(run.root, {
			fallbackMs: REGISTRY_FALLBACK_MS,
		});
		const targets = new Set(targetApps);
		try {
			const polled = await pollRuns(
				async () => (await watch.read()).find(sameRun),
				(entry) => (entry ? checkSelection(entry, targets, input) : []),
				{ deadline: started.deadline, next: watch.next },
			);
			latest = polled.last;
			if (polled.kind === "settled") {
				failures.push(...polled.value);
				if (failures.length) exitCode = RESTART_EXIT.notReady;
			} else {
				exitCode = RESTART_EXIT.timedOut;
				failures.push(
					plainFailure(
						"Timed out waiting for the live run to finish starting.",
					),
				);
			}
		} finally {
			watch.close();
		}
	} else {
		latest = (await findRunsByRoot(run.root)).find(sameRun);
	}

	if (!latest && exitCode === RESTART_EXIT.ok) {
		exitCode = wait === undefined ? RESTART_EXIT.failed : RESTART_EXIT.notReady;
		failures.push(plainFailure("The active run ended during startup."));
	}
	if (!json) for (const failure of failures) printFailure(failure);
	return { run: latest, exitCode, results: started.results, failures };
}

function checkSelection(
	run: RunEntry,
	targets: ReadonlySet<string>,
	input: LiveStart,
): RunFailure[] | undefined {
	const apps = run.apps.filter((app) => targets.has(app.name));
	const failures: RunFailure[] = [];
	let pending = apps.length < targets.size;
	for (const app of apps) {
		const verdict = healthVerdict(app);
		if (!verdict) pending = true;
		else if (verdict !== "ready") {
			failures.push(
				describeAppFailure({
					app: app.name,
					reason: verdict,
					tail: [],
					setupHints: [],
				}),
			);
		}
	}
	if (failures.length) return failures;
	if (input.waitSeed) {
		const seed = seedWaitVerdict(run);
		if (seed === "failed" && run.seed) return [seedFailure(run.seed.command)];
		if (seed === "pending") return;
	}
	if (pending) return;
	if (!input.warm) return [];
	const warm = warmWaitState(input.warm === "all" ? run.apps : apps);
	if (!warm.pending || warm.failures.length > 0) return warm.failures;
}

/** `dev --detach` in a checkout with a live run: add what it lacks, answer as a detached start. */
export async function mergeIntoLiveRun(
	{ root, targetApps, allStartableApps }: StartPlan,
	liveRun: RunEntry,
	values: DevArgs["values"],
): Promise<number> {
	const { json } = values;
	const {
		run,
		results,
		exitCode: code,
		failures,
	} = await startInLiveRun({
		run: liveRun,
		targetApps,
		json,
		wait: DETACH_TIMEOUT_SECONDS,
		waitSeed: values["wait-seed"],
		warm: values["wait-warmed"] ? "all" : undefined,
	});
	let outcome: DetachedResultJson["outcome"] = "failed";
	if (code === RESTART_EXIT.ok) outcome = "up";
	else if (code === RESTART_EXIT.timedOut) outcome = "timeout";
	const exitCode = OUTCOME_EXIT[outcome];

	for (const item of results) {
		if (restartExit(item) === RESTART_EXIT.ok) continue;
		const wait = item.wait;
		if (wait?.seed === "failed" && item.reseed) {
			failures.push(seedFailure(item.reseed));
			continue;
		}
		const reason =
			wait?.app !== "ready" ? wait?.app : (wait.warmed ?? wait.seed);
		failures.push({
			code: "APP_FAILED",
			cause: reason
				? `${item.app} did not become ready (${reason})`
				: item.message,
			step: item.app,
			output: [],
			hints: item.hints,
			next: [`\`${cliName()} logs ${item.app}\` has its whole output`],
		});
	}

	// A run that ended has nothing up, and nothing left to say about its start.
	const fields = run
		? detachedFieldsFromRun(
				run,
				allStartableApps.filter(
					(name) => !run.apps.some((app) => app.name === name),
				),
			)
		: {
				pid: liveRun.pid,
				apps: [],
				services: [],
				profile: liveRun.profile,
				notStarted: [],
				idleLimitMs: null,
			};
	if (json) {
		const report = run && readDetachedReport(root, run.pid);
		const document: DetachedResultJson = {
			version: 1,
			outcome,
			exitCode,
			log: detachedLogPath(root, fields.pid),
			...fields,
			portOffset: report?.portOffset ?? null,
			hostsWarnings: report?.hostsWarnings ?? [],
			linkWarnings: report?.linkWarnings ?? [],
			failures,
		};
		log.line(JSON.stringify(document, null, 2));
		return exitCode;
	}

	for (const app of fields.apps) {
		const url = app.url ? `  ${app.url}` : "";
		log.line(`  ${app.name}: ${app.status}${url}`);
	}
	if (outcome === "up") {
		log.success(
			`Reusing live run (pid ${fields.pid}); stop it with \`${cliName()} stop\`.`,
		);
	}
	return exitCode;
}
