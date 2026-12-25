import type { RunEntry } from "../../core/run-registry";
import { detachedRunMode } from "../../core/runtime-flags";
import {
	createNoopPhaseTimer,
	createPhaseTimer,
	withPhase,
} from "../../core/timing";
import { defineCommand } from "../command-spec";
import {
	assertDevArgs,
	DEV_EXITS,
	DEV_JSON,
	DEV_SPEC,
	requestedApps,
	timingRequested,
} from "../dev-flags";
import { toCliError } from "../errors";
import type { DetachedResultJson } from "../json-documents";
import * as log from "../log";
import type { StartPlan } from "../profile-compat";
import type { RunFailure } from "../run-failure";

function emitDetachedFailureJson(
	exitCode: number,
	pid: number,
	logPath: string,
	failures: RunFailure[],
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
		failures,
		idleLimitMs: null,
	};
	log.line(JSON.stringify(document, null, 2));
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
			const { values } = parsed;
			const { requireConfigLocation } =
				await import("../../loader/find-config-file");
			const request = { profile: values.profile, apps: requestedApps(parsed) };
			let root: string;
			let plan: StartPlan | undefined;
			let liveRun: RunEntry | undefined;
			let conflict: RunFailure | undefined;
			try {
				const location = requireConfigLocation(process.cwd(), {
					configPath: values.config,
				});
				root = location.root;
				if (!values.takeover && values.expose === undefined) {
					const [{ findRunsByRoot }, { runsThatCanStart }] = await Promise.all([
						import("../../core/run-registry"),
						import("../dev-late-start"),
					]);
					const liveRuns = runsThatCanStart(await findRunsByRoot(root));
					if (liveRuns.length === 1) liveRun = liveRuns[0];
				}
				const explicit =
					request.profile !== undefined || request.apps !== undefined;
				if (liveRun || explicit) {
					const { loadStartPlan, profileConflict } =
						await import("../profile-compat");
					plan = await loadStartPlan(location, request);
					if (liveRun) conflict = profileConflict(plan, liveRun, true);
				}
			} catch (error) {
				if (!values.json) throw error;
				const { message, hints } = toCliError(error);
				return emitDetachedFailureJson(
					1,
					process.pid,
					"",
					[{ cause: message, output: [], hints, next: [] }],
					values.profile,
				);
			}
			if (plan && liveRun) {
				if (!conflict) {
					const { mergeIntoLiveRun } = await import("../live-start");
					return mergeIntoLiveRun(plan, liveRun, values);
				}
				if (!values.json) {
					log.errorNow(conflict.cause, conflict.hints);
					return 2;
				}
				const { detachedLogPath } = await import("../../core/process/app-logs");
				return emitDetachedFailureJson(
					2,
					liveRun.pid,
					detachedLogPath(root, liveRun.pid),
					[conflict],
					liveRun.profile,
				);
			}
			const { detachDev } = await import("../dev-detach");
			return detachDev(root, parsed.values);
		}

		const timer = timingRequested(parsed.values)
			? createPhaseTimer({ startedAt: 0, json: parsed.values["timing-json"] })
			: createNoopPhaseTimer();

		try {
			await timer.run(async () => {
				// Overlap loading run-cli with config evaluation so the CLI runtime
				// module graph is ready the moment `loadDevEnv` returns.
				const runCliModule = import("../run-cli");
				runCliModule.catch(() => {});

				// The runtime has to be known before the environment is built, so it is
				// read here rather than inside runCli, which is handed a finished env.
				const env = await withPhase("config and ports", async () =>
					(await import("../../loader")).loadDevEnv({
						configPath: parsed.values.config,
						containerRuntime: parsed.values.runtime,
						profile: parsed.values.profile,
						onlyApps: requestedApps(parsed),
					}),
				);

				await (await runCliModule).runCli(env, { parsed, timer });
			});
		} catch (error) {
			timer.report();
			throw error;
		}

		return 0;
	},
});
