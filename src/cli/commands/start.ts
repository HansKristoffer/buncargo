import { findRunsByRoot } from "../../core/run-registry";
import { cliName } from "../../core/runtime-flags";
import { requireConfigLocation } from "../../loader";
import { defineCommand } from "../command-spec";
import {
	DETACH_TIMEOUT_SECONDS,
	runDetached,
	runDetachedOutcome,
} from "../dev-detach";
import { runsThatCanStart } from "../dev-late-start";
import { argumentsError, CliError, toCliError } from "../errors";
import type { StartJson } from "../json-documents";
import { type LiveStart, startInLiveRun } from "../live-start";
import * as log from "../log";
import {
	loadStartPlan,
	profileConflict,
	type StartPlan,
} from "../profile-compat";
import { DEFAULT_WAIT_SECONDS, validateTimeoutSeconds } from "./wait";

/** Exit codes for `buncargo start` (aligned with `restart` and `dev --detach`). */
export const START_EXIT = {
	ok: 0,
	failed: 1,
	conflict: 2,
	refused: 3,
	notReady: 4,
	timedOut: 5,
	seedFailed: 6,
} as const;

function buildFreshArgv(input: {
	profile?: string;
	apps?: readonly string[];
}): string[] {
	const [execPath = process.execPath, script = process.argv[1] ?? ""] =
		process.argv;
	const args = [execPath, script, "dev"];
	if (input.profile !== undefined) args.push(`--profile=${input.profile}`);
	if (input.apps !== undefined && input.apps.length > 0) {
		args.push(...input.apps);
	}
	return args;
}

function emitStartJson(document: StartJson): number {
	log.line(JSON.stringify(document, null, 2));
	return document.exitCode;
}

export const startCommand = defineCommand({
	spec: {
		name: "start",
		usage: "start [<app>...] [options]",
		summary:
			"Start apps or a profile in the active run, or start a new background run",
		flags: {
			profile: {
				kind: "string",
				value: "<name>",
				description: "Start the apps of this profile",
			},
			wait: {
				kind: "boolean",
				description:
					"Return once every started app is ready (and any seed rerun ended)",
			},
			warmed: {
				kind: "boolean",
				description:
					"Wait until every path in each started app's warm list has compiled (implies --wait)",
			},
			timeout: {
				kind: "string",
				value: "<seconds>",
				description: `With --wait / --warmed: give up after this long; 0 waits forever (default: ${DEFAULT_WAIT_SECONDS})`,
				validate: validateTimeoutSeconds,
			},
			root: {
				kind: "string",
				value: "<path>",
				description: "Checkout whose run to act on (default: this one)",
			},
			run: {
				kind: "string",
				value: "<session>",
				description: "One run session from buncargo runs",
			},
			json: {
				kind: "boolean",
				description: "One JSON document on stdout",
			},
		},
		args: [
			{
				name: "<app>",
				description: "App(s) to start (default: active/default profile)",
				variadic: true,
			},
		],
		examples: [
			{
				command: "buncargo start admin web --wait",
				description: "Add admin and web to the live run and wait until ready",
			},
			{
				command: "buncargo start --profile=full --wait --warmed --json",
				description:
					"Merge profile apps/services into the live run (or boot fresh) and wait until warmed",
			},
		],
	},
	exits: {
		[START_EXIT.ok]: "every requested app is started/running",
		[START_EXIT.failed]:
			"an app could not start, or bad arguments / config error",
		[START_EXIT.conflict]:
			"requested --profile conflicts with the active run's profile config",
		[START_EXIT.refused]: "the live run refused to start an app",
		[START_EXIT.notReady]:
			"with --wait: an app failed, stopped or failed to warm",
		[START_EXIT.timedOut]: "with --wait: an app was not ready/warmed in time",
		[START_EXIT.seedFailed]: "with --wait: a seed rerun after starting failed",
	},
	json: "StartJson (--json)",
	run: async ({ values, positionals }) => {
		if (positionals.length > 0 && values.profile !== undefined) {
			throw argumentsError(
				["Choose either <app>... or --profile, not both."],
				"start",
			);
		}
		const json = values.json === true;
		const waitEnabled = values.wait === true || values.warmed === true;
		const waitSeconds = waitEnabled
			? Number(values.timeout ?? DEFAULT_WAIT_SECONDS)
			: undefined;

		const request = {
			profile: values.profile,
			apps: positionals.length > 0 ? positionals : undefined,
		};
		let plan: StartPlan;
		try {
			const location = requireConfigLocation(values.root ?? process.cwd());
			plan = await loadStartPlan(location, request);
		} catch (error) {
			if (!json) throw error;
			const cliError = toCliError(error);
			return emitStartJson({
				version: 1,
				exitCode: START_EXIT.failed,
				mode: "fresh",
				pid: null,
				...(values.profile ? { profile: values.profile } : {}),
				apps: [],
				failures: [
					{
						cause: cliError.message,
						output: [],
						hints: cliError.hints,
						next: [],
					},
				],
			});
		}

		const allRuns = (await findRunsByRoot(plan.root)).filter(
			(run) => !values.run || run.sessionId === values.run,
		);
		const liveRuns = runsThatCanStart(allRuns);

		if (liveRuns.length > 1) {
			const bin = cliName();
			const message = `${liveRuns.length} runs of ${plan.root} are active; pass --run=<session>.`;
			const hints = [`\`${bin} runs\` lists active sessions.`];
			if (json) {
				return emitStartJson({
					version: 1,
					exitCode: START_EXIT.failed,
					mode: "live",
					pid: null,
					apps: [],
					failures: [{ cause: message, output: [], hints, next: [] }],
				});
			}
			throw new CliError(message, hints);
		}

		const liveRun = liveRuns[0];
		if (!liveRun) {
			return startFreshRun({
				root: plan.root,
				...request,
				warmed: values.warmed === true,
				json,
				timeoutMs:
					waitSeconds === 0
						? Number.POSITIVE_INFINITY
						: (waitSeconds ?? DETACH_TIMEOUT_SECONDS) * 1000,
			});
		}

		const conflict = profileConflict(plan, liveRun, false);
		if (conflict) {
			if (json) {
				return emitStartJson({
					version: 1,
					exitCode: START_EXIT.conflict,
					mode: "live",
					pid: liveRun.pid,
					profile: liveRun.profile,
					apps: [],
					failures: [conflict],
				});
			}
			log.errorNow(conflict.cause, conflict.hints);
			return START_EXIT.conflict;
		}

		return addAppsToLiveRun({
			run: liveRun,
			targetApps: plan.targetApps,
			json,
			wait: waitSeconds,
			warm: values.warmed ? "requested" : undefined,
		});
	},
});

async function addAppsToLiveRun(input: LiveStart): Promise<number> {
	const { targetApps, json } = input;
	const { run, results, exitCode, failures } = await startInLiveRun(input);
	const resultByApp = new Map(results.map((result) => [result.app, result]));
	const latestByName = new Map(run?.apps.map((app) => [app.name, app]));

	const apps: StartJson["apps"] = targetApps.map((name) => {
		const started = resultByApp.get(name);
		const row = latestByName.get(name);
		if (!started) {
			const status = row?.status ?? "stopped";
			const down = status === "failed" || status === "stopped";
			if (!json && row) {
				const url = row.openUrl ? `  ${row.openUrl}` : "";
				log.info(`${name} is already ${status}${url}`);
			}
			return {
				name,
				outcome: down ? "failed" : "already-running",
				status,
				url: row?.openUrl || null,
				loopbackUrl: row?.loopbackUrl || null,
			};
		}
		return {
			name,
			outcome: started.outcome,
			status:
				row?.status ?? (started.wait?.app === "ready" ? "ready" : "starting"),
			url: started.url ?? (row?.openUrl || null),
			loopbackUrl: started.loopbackUrl ?? (row?.loopbackUrl || null),
			message: started.message,
			...(started.hints.length > 0 ? { hints: started.hints } : {}),
			...(started.wait ? { wait: started.wait } : {}),
		};
	});

	if (json) {
		return emitStartJson({
			version: 1,
			exitCode,
			mode: "live",
			pid: run?.pid ?? null,
			profile: run?.profile,
			apps,
			...(failures.length > 0 ? { failures } : {}),
		});
	}
	return exitCode;
}

async function startFreshRun(input: {
	root: string;
	profile?: string;
	apps?: readonly string[];
	warmed: boolean;
	json: boolean;
	timeoutMs: number;
}): Promise<number> {
	const options = {
		root: input.root,
		cwd: input.root,
		keep: false,
		argv: buildFreshArgv(input),
		timeoutMs: input.timeoutMs,
		waitWarmed: input.warmed,
	};
	const startExit = (code: number) => (code === 2 ? START_EXIT.timedOut : code);
	if (!input.json)
		return startExit(await runDetached({ ...options, json: false }));

	const { exitCode, document } = await runDetachedOutcome(options);
	return emitStartJson({
		version: 1,
		exitCode: startExit(exitCode),
		mode: "fresh",
		pid: document.pid,
		...(document.profile ? { profile: document.profile } : {}),
		apps: document.apps.map((app) => ({
			...app,
			outcome:
				app.status === "failed" || app.status === "stopped"
					? "failed"
					: "started",
		})),
		...(document.failures.length > 0 ? { failures: document.failures } : {}),
	});
}
