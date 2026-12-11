import type { RunEntry } from "../../core/run-registry";
import { cliName, detachedRunMode } from "../../core/runtime-flags";
import { createNoopPhaseTimer, createPhaseTimer } from "../../core/timing";
import type { IntegrationConfig } from "../../types";
import { defineCommand } from "../command-spec";
import {
	assertDevArgs,
	DEV_EXITS,
	DEV_JSON,
	DEV_SPEC,
	type DevArgs,
	requestedApps,
	timingRequested,
} from "../dev-flags";
import { toCliError } from "../errors";
import type { DetachedResultJson } from "../json-documents";
import * as log from "../log";
import type { RunFailure } from "../run-failure";

const MERGE_TIMEOUT_SECONDS = 10 * 60;
const MERGE_TIMEOUT_MS = MERGE_TIMEOUT_SECONDS * 1000;

function emitDetachedFailureJson(
	exitCode: number,
	pid: number,
	logPath: string,
	failure: RunFailure,
	profile?: string,
): number {
	const document: DetachedResultJson = {
		version: 1,
		outcome: "failed",
		exitCode,
		pid,
		log: logPath,
		apps: [],
		services: [],
		portOffset: null,
		...(profile !== undefined ? { profile } : {}),
		notStarted: [],
		hostsWarnings: [],
		linkWarnings: [],
		failures: [failure],
		idleLimitMs: null,
	};
	log.line(JSON.stringify(document, null, 2));
	return exitCode;
}

async function mergeIntoLiveSupervisor(input: {
	root: string;
	liveRun: RunEntry;
	targetApps: readonly string[];
	allStartableApps: readonly string[];
	values: DevArgs["values"];
}): Promise<number> {
	const [
		{ findRunsByRoot },
		{ detachedLogPath },
		{ detachedFieldsFromRun, readDetachedReport },
		{ notStartedAppsForRun, waitForLiveRunSettle },
		{ RESTART_EXIT, restartAppsInRun },
	] = await Promise.all([
		import("../../core/run-registry"),
		import("../../core/process/app-logs"),
		import("../dev-detach"),
		import("../profile-compat"),
		import("./restart"),
	]);
	const { root, liveRun, targetApps, allStartableApps, values } = input;
	const json = values.json === true;
	const liveByName = new Map(liveRun.apps.map((app) => [app.name, app]));
	const missingApps = targetApps.filter((name) => {
		const row = liveByName.get(name);
		return (
			!row ||
			(row.status !== "ready" &&
				row.status !== "starting" &&
				row.status !== "reused")
		);
	});

	const failures: RunFailure[] = [];
	let exitCode = 0;

	if (missingApps.length > 0) {
		const started = await restartAppsInRun({
			root,
			session: liveRun.sessionId,
			names: missingApps,
			json,
			wait: MERGE_TIMEOUT_SECONDS,
			warmed: values["wait-warmed"] === true,
			runs: [liveRun],
		});
		if (started.exitCode !== RESTART_EXIT.ok) {
			exitCode = started.exitCode === RESTART_EXIT.timedOut ? 2 : 1;
			for (const item of started.results) {
				if (item.outcome !== "started" && item.outcome !== "restarted") {
					failures.push({
						code: "APP_FAILED",
						cause: item.message,
						step: item.app,
						output: [],
						hints: item.hints,
						next: [`\`${cliName()} logs ${item.app}\` has its whole output`],
					});
				} else if (
					item.wait &&
					(item.wait.app !== "ready" ||
						item.wait.warmed === "failed" ||
						item.wait.warmed === "down")
				) {
					failures.push({
						code: "APP_FAILED",
						cause: `${item.app} did not become ready (${item.wait.warmed ?? item.wait.app})`,
						step: item.app,
						output: [],
						hints: [],
						next: [`\`${cliName()} logs ${item.app}\` has its whole output`],
					});
				}
			}
		}
	}

	let latest =
		(await findRunsByRoot(root)).find(
			(run) => run.sessionId === liveRun.sessionId,
		) ?? liveRun;

	if (exitCode === 0 && (values["wait-seed"] || values["wait-warmed"])) {
		const settled = await waitForLiveRunSettle(latest, {
			waitSeed: values["wait-seed"] === true,
			waitWarmed: values["wait-warmed"] === true,
			timeoutMs: MERGE_TIMEOUT_MS,
		});
		if (settled.run) latest = settled.run;
		if (settled.timedOut) {
			exitCode = 2;
		} else if (settled.failures.length > 0) {
			failures.push(...settled.failures);
			exitCode = 1;
		}
	}

	const notStarted = notStartedAppsForRun(allStartableApps, latest);
	const fields = detachedFieldsFromRun(latest, notStarted);
	const logPath = detachedLogPath(root, latest.pid);
	const existingReport = readDetachedReport(root, latest.pid);
	const outcome: DetachedResultJson["outcome"] =
		exitCode === 2 ? "timeout" : exitCode === 0 ? "up" : "failed";

	if (json) {
		const document: DetachedResultJson = {
			version: 1,
			outcome,
			exitCode,
			log: logPath,
			...fields,
			portOffset: existingReport?.portOffset ?? null,
			hostsWarnings: existingReport?.hostsWarnings ?? [],
			linkWarnings: existingReport?.linkWarnings ?? [],
			failures,
		};
		log.line(JSON.stringify(document, null, 2));
		return exitCode;
	}

	for (const app of fields.apps) {
		const url = app.url ? `  ${app.url}` : "";
		log.line(`  ${app.name}: ${app.status}${url}`);
	}
	if (exitCode === 0) {
		log.success(
			`Reusing live run (pid ${latest.pid}); stop it with \`${cliName()} stop\`.`,
		);
	}
	return exitCode;
}

export const devCommand = defineCommand({
	spec: DEV_SPEC,
	exits: DEV_EXITS,
	json: DEV_JSON,
	run: async (parsed) => {
		assertDevArgs(parsed);
		// The background run loads the config and builds the environment; this
		// process validates `--profile` / `<app>` synchronously before spawning
		// so bad flags never daemonize, and merges additive requests into an
		// existing live supervisor instead of spawning a split-brain second one.
		if (parsed.values.detach && detachedRunMode() === undefined) {
			const { findCheckoutRoot } =
				await import("../../loader/find-config-file");
			const root = findCheckoutRoot(process.cwd(), {
				configPath: parsed.values.config,
			});
			if (root === undefined) {
				const message =
					"No config file found. Create dev.config.ts with: export default defineDevConfig({ ... })";
				if (parsed.values.json) {
					return emitDetachedFailureJson(
						1,
						process.pid,
						"",
						{ cause: message, output: [], hints: [], next: [] },
						parsed.values.profile,
					);
				}
				log.fail(message);
			}

			const [{ findRunsByRoot }, { runsThatCanStart }] = await Promise.all([
				import("../../core/run-registry"),
				import("../dev-late-start"),
			]);
			const liveRuns =
				!parsed.values.takeover && parsed.values.expose === undefined
					? runsThatCanStart(
							await findRunsByRoot(root).catch((): RunEntry[] => []),
						)
					: [];
			const explicitApps = requestedApps(parsed);
			const needsPrecheck =
				parsed.values.profile !== undefined ||
				explicitApps !== undefined ||
				liveRuns.length > 0;

			let prechecked:
				| {
						root: string;
						config: IntegrationConfig;
						targetApps: string[];
						allStartableApps: string[];
				  }
				| undefined;
			if (needsPrecheck) {
				const { loadConfigForPrecheck, resolveRequestedApps } =
					await import("../profile-compat");
				try {
					const loaded = await loadConfigForPrecheck(process.cwd(), {
						configPath: parsed.values.config,
						profile: parsed.values.profile,
					});
					if (loaded) {
						const resolved = resolveRequestedApps(loaded.config, {
							profile: parsed.values.profile,
							apps: explicitApps,
						});
						prechecked = {
							root: loaded.root,
							config: loaded.config,
							...resolved,
						};
					}
				} catch (error) {
					if (parsed.values.json) {
						const cliError = toCliError(error);
						return emitDetachedFailureJson(
							1,
							process.pid,
							"",
							{
								cause: cliError.message,
								output: [],
								hints: cliError.hints,
								next: [],
							},
							parsed.values.profile,
						);
					}
					throw error;
				}
			}

			if (prechecked && liveRuns.length === 1) {
				const liveRun = liveRuns[0];
				if (liveRun) {
					if (
						explicitApps === undefined &&
						liveRun.profile !== parsed.values.profile
					) {
						const [
							{ checkProfileCompatibility, profileConflictError },
							{ detachedLogPath },
						] = await Promise.all([
							import("../profile-compat"),
							import("../../core/process/app-logs"),
						]);
						const compat = checkProfileCompatibility(
							prechecked.config.profiles,
							liveRun.profile,
							parsed.values.profile,
						);
						if (!compat.compatible) {
							const conflict = profileConflictError({
								activeProfile: liveRun.profile,
								requestedProfile: parsed.values.profile,
								pid: liveRun.pid,
								diffFields: compat.diffFields,
								allowTakeoverHint: true,
							});
							if (parsed.values.json) {
								return emitDetachedFailureJson(
									2,
									liveRun.pid,
									detachedLogPath(prechecked.root, liveRun.pid),
									{
										code: "PROFILE_CONFLICT",
										cause: conflict.message,
										output: [],
										hints: conflict.hints,
										next: [],
									},
									liveRun.profile,
								);
							}
							log.errorNow(conflict.message, conflict.hints);
							return 2;
						}
					}

					return mergeIntoLiveSupervisor({
						root: prechecked.root,
						liveRun,
						targetApps: prechecked.targetApps,
						allStartableApps: prechecked.allStartableApps,
						values: parsed.values,
					});
				}
			}

			const { detachDev } = await import("../dev-detach");
			return detachDev(root, parsed.values);
		}

		const timer = timingRequested(parsed.values)
			? createPhaseTimer({ startedAt: 0, json: parsed.values["timing-json"] })
			: createNoopPhaseTimer();

		try {
			// Overlap loading run-cli with config evaluation so the CLI runtime
			// module graph is ready the moment `loadDevEnv` returns.
			const runCliModule = import("../run-cli");
			runCliModule.catch(() => {});

			// The runtime has to be known before the environment is built, so it is
			// read here rather than inside runCli, which is handed a finished env.
			const env = await timer.measure("config and ports", async () =>
				(await import("../../loader")).loadDevEnv({
					configPath: parsed.values.config,
					containerRuntime: parsed.values.runtime,
					profile: parsed.values.profile,
					onlyApps: requestedApps(parsed),
				}),
			);

			await (await runCliModule).runCli(env, { parsed, timer });
		} catch (error) {
			timer.report();
			throw error;
		}

		return 0;
	},
});
