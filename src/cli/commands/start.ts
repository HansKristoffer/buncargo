import { findRunsByRoot, type RunEntry } from "../../core/run-registry";
import { cliName } from "../../core/runtime-flags";
import { findCheckoutRoot } from "../../loader";
import { defineCommand } from "../command-spec";
import { runDetached, runDetachedOutcome } from "../dev-detach";
import { runsThatCanStart } from "../dev-late-start";
import { argumentsError, CliError, toCliError } from "../errors";
import type { RestartResultJson, StartJson } from "../json-documents";
import * as log from "../log";
import {
	checkProfileCompatibility,
	loadConfigForPrecheck,
	profileConflictError,
	resolveRequestedApps,
	waitForLiveRunSettle,
} from "../profile-compat";
import { restartAppsInRun } from "./restart";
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

const FRESH_DETACH_TIMEOUT_MS = 10 * 60_000;

function isLiveAppStatus(status: string): boolean {
	return status === "ready" || status === "starting" || status === "reused";
}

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

function mapRestartOutcome(
	outcome: RestartResultJson["outcome"],
): StartJson["apps"][number]["outcome"] {
	return outcome;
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

		const cwd = values.root ?? process.cwd();
		const root = values.root ?? findCheckoutRoot(cwd);
		if (root === undefined) {
			const err = new CliError(
				"No config file found. Create dev.config.ts with: export default defineDevConfig({ ... })",
			);
			if (json) {
				return emitStartJson({
					version: 1,
					exitCode: START_EXIT.failed,
					mode: "fresh",
					pid: null,
					apps: [],
					failures: [
						{
							cause: err.message,
							output: [],
							hints: err.hints,
							next: [],
						},
					],
				});
			}
			throw err;
		}

		let loaded: Awaited<ReturnType<typeof loadConfigForPrecheck>>;
		let targetApps: string[];
		try {
			loaded = await loadConfigForPrecheck(root, { profile: values.profile });
			if (!loaded) {
				throw new CliError(
					"No config file found. Create dev.config.ts with: export default defineDevConfig({ ... })",
				);
			}
			({ targetApps } = resolveRequestedApps(loaded.config, {
				profile: values.profile,
				apps: positionals.length > 0 ? positionals : undefined,
			}));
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

		const allRuns = (await findRunsByRoot(loaded.root)).filter(
			(run) => !values.run || run.sessionId === values.run,
		);
		const liveRuns = runsThatCanStart(allRuns);

		if (liveRuns.length > 1) {
			const bin = cliName();
			const message = `${liveRuns.length} runs of ${loaded.root} are active; pass --run=<session>.`;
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
			const freshTimeoutMs =
				waitSeconds === 0
					? Number.POSITIVE_INFINITY
					: waitSeconds !== undefined
						? waitSeconds * 1000
						: FRESH_DETACH_TIMEOUT_MS;
			return startFreshRun({
				root: loaded.root,
				profile: values.profile,
				apps: positionals.length > 0 ? positionals : undefined,
				warmed: values.warmed === true,
				json,
				timeoutMs: freshTimeoutMs,
			});
		}

		if (positionals.length === 0 && liveRun.profile !== values.profile) {
			const compat = checkProfileCompatibility(
				loaded.config.profiles,
				liveRun.profile,
				values.profile,
			);
			if (!compat.compatible) {
				const conflict = profileConflictError({
					activeProfile: liveRun.profile,
					requestedProfile: values.profile,
					pid: liveRun.pid,
					diffFields: compat.diffFields,
					allowTakeoverHint: false,
				});
				if (json) {
					return emitStartJson({
						version: 1,
						exitCode: START_EXIT.conflict,
						mode: "live",
						pid: liveRun.pid,
						...(liveRun.profile ? { profile: liveRun.profile } : {}),
						apps: [],
						failures: [
							{
								code: "PROFILE_CONFLICT",
								cause: conflict.message,
								output: [],
								hints: conflict.hints,
								next: [],
							},
						],
					});
				}
				log.errorNow(conflict.message, conflict.hints);
				return START_EXIT.conflict;
			}
		}

		return addAppsToLiveRun({
			root: loaded.root,
			liveRun,
			targetApps,
			json,
			wait: waitSeconds,
			warmed: values.warmed === true,
		});
	},
});

async function addAppsToLiveRun(input: {
	root: string;
	liveRun: RunEntry;
	targetApps: readonly string[];
	json: boolean;
	wait: number | undefined;
	warmed: boolean;
}): Promise<number> {
	const { root, liveRun, targetApps, json, wait, warmed } = input;
	const liveRowByName = new Map(liveRun.apps.map((app) => [app.name, app]));

	const toStart = targetApps.filter((name) => {
		const row = liveRowByName.get(name);
		return !row || !isLiveAppStatus(row.status);
	});

	let exitCode: number = START_EXIT.ok;
	const resultByApp = new Map<string, RestartResultJson>();
	if (toStart.length > 0) {
		const started = await restartAppsInRun({
			root,
			session: liveRun.sessionId,
			names: toStart,
			json,
			wait,
			warmed,
			runs: [liveRun],
		});
		exitCode = started.exitCode;
		for (const item of started.results) resultByApp.set(item.app, item);
	}

	let refreshedRun =
		(await findRunsByRoot(root)).find(
			(run) => run.sessionId === liveRun.sessionId,
		) ?? liveRun;
	const failures: StartJson["failures"] = [];
	if (exitCode === START_EXIT.ok && warmed && toStart.length === 0) {
		const settleTimeoutMs =
			wait === 0
				? Number.POSITIVE_INFINITY
				: (wait ?? DEFAULT_WAIT_SECONDS) * 1000;
		const settled = await waitForLiveRunSettle(refreshedRun, {
			waitWarmed: true,
			timeoutMs: settleTimeoutMs,
		});
		if (settled.run) refreshedRun = settled.run;
		if (settled.timedOut) {
			exitCode = START_EXIT.timedOut;
		} else if (settled.failures.length > 0) {
			failures.push(...settled.failures);
			exitCode = START_EXIT.notReady;
		}
	}
	const latestByName = new Map(refreshedRun.apps.map((app) => [app.name, app]));

	const apps: StartJson["apps"] = targetApps.map((name) => {
		const started = resultByApp.get(name);
		const row = latestByName.get(name);
		if (!started) {
			const status = row?.status ?? "ready";
			if (!json) {
				const url = row?.openUrl ? `  ${row.openUrl}` : "";
				log.info(`${name} is already ${status}${url}`);
			}
			return {
				name,
				outcome: "already-running",
				status,
				url: row?.openUrl || null,
				loopbackUrl: row?.loopbackUrl || null,
			};
		}
		return {
			name,
			outcome: mapRestartOutcome(started.outcome),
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
			pid: refreshedRun.pid,
			...(refreshedRun.profile ? { profile: refreshedRun.profile } : {}),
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
	const argv = buildFreshArgv({ profile: input.profile, apps: input.apps });
	if (!input.json) {
		const exitCode = await runDetached({
			root: input.root,
			cwd: input.root,
			keep: false,
			json: false,
			argv,
			timeoutMs: input.timeoutMs,
			waitWarmed: input.warmed,
		});
		return exitCode === 2
			? START_EXIT.timedOut
			: exitCode === 0
				? START_EXIT.ok
				: START_EXIT.failed;
	}

	const { exitCode, document } = await runDetachedOutcome({
		root: input.root,
		cwd: input.root,
		keep: false,
		argv,
		timeoutMs: input.timeoutMs,
		waitWarmed: input.warmed,
	});
	const startDoc: StartJson = {
		version: 1,
		exitCode:
			exitCode === 2
				? START_EXIT.timedOut
				: exitCode === 0
					? START_EXIT.ok
					: START_EXIT.failed,
		mode: "fresh",
		pid: document.pid,
		...(document.profile ? { profile: document.profile } : {}),
		apps: document.apps.map((app) => ({
			name: app.name,
			outcome:
				app.status === "ready" ||
				app.status === "starting" ||
				app.status === "reused"
					? "started"
					: "failed",
			status: app.status,
			url: app.url,
			loopbackUrl: app.loopbackUrl,
		})),
		...(document.failures.length > 0 ? { failures: document.failures } : {}),
	};
	return emitStartJson(startDoc);
}
