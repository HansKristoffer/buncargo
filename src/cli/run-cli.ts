import { getErrorMessage, once, startTimer, typedSwitch } from "hanzio";
import {
	describeUnknownProfile,
	profileAppLimit,
	selectActiveProfile,
} from "../config";
import {
	availableContainerRuntimes,
	containerRuntimeForEnv,
	replaceStaleStacksOn,
} from "../container-runtime";
import { environmentOpenUrl } from "../core/app-url";
import { MONOTONIC_CLOCK } from "../core/clock";
import { withSignal } from "../core/deadline";
import {
	getRoutesPath,
	removeHostRoutes,
	routesDownRemoves,
} from "../core/hosts";
import { releaseLeases } from "../core/leases";
import { linkStartupIssues, resolveLiveLinksAsync } from "../core/links";
import type { AppLife } from "../core/process/app-lifecycle";
import { stopDevServers } from "../core/process/dev-servers";
import { stripTerminalOutput } from "../core/process/output-capture";
import { selectReactiveTasks } from "../core/process/reactive-tasks";
import type { RunOutput } from "../core/process/run-output";
import {
	askConfirm,
	isInteractive,
	PromptInterruptedError,
} from "../core/prompt";
import {
	flushRunPatches,
	recordAppUrls,
	recordRunCapture,
} from "../core/run-publish";
import { connectTokens, detachedRunMode, isCI } from "../core/runtime-flags";
import { ResourceScope, withScope } from "../core/scope";
import {
	formatDone,
	formatStep,
	formatWarn,
	joinColoredNames,
} from "../core/style";
import {
	createNoopPhaseTimer,
	createPhaseTimer,
	type PhaseTimer,
} from "../core/timing";
import { startPublicTunnels } from "../core/tunnel";
import { WATCHDOG_IDLE_TIMEOUT_MS } from "../core/watchdog-constants";
import {
	type BackgroundServices,
	type EnvironmentInternals,
	internalsOf,
	type Prepared,
	type PreparedSeed,
	type PrepareOptions,
	reseedingApps,
	SeedFailedError,
	type SeedRuns,
	TERMINAL_OUTPUT,
} from "../environment";
import { assertSeedSucceeded } from "../environment/seed-startup";
import { planStart, startableApps } from "../planning";
import type {
	AnyDevEnvironment,
	AppConfig,
	CliOptions,
	DevEnvironment,
	LinkInspection,
	ResolvedApp,
	SeedOutcome,
	ServiceConfig,
} from "../types";
import { checkMenuBarAppUpdate, offerMenuBarApp } from "./bar-offer";
import {
	buildCheckContext,
	checkFailureError,
	describeCheckFailures,
	isWarning,
	runChecks,
} from "./checks";
import { defineCommand, runCommand } from "./command-spec";
import { allChecks } from "./core-checks";
import type { DevConnect } from "./dev-connect";
import {
	assertDevArgs,
	DEV_EXITS,
	DEV_JSON,
	DEV_SPEC,
	type DevArgs,
	destructiveModeGate,
	exposeRequested,
	exposeTargets,
	ignoredFlagWarnings,
	isOneShot,
	requestedApps,
	timingRequested,
	tuiMode,
} from "./dev-flags";
import {
	activateNamedHosts,
	machineNamedHostsDeps,
	type NamedHostsTarget,
	reclaimAppRoute,
	releaseNamedHosts,
} from "./dev-hosts";
import { listenForInterrupts } from "./dev-interrupts";
import { bindLateStarts, leftOutApps } from "./dev-late-start";
import {
	cliLeasePolicy,
	leaseHints,
	leaseSkipLines,
	warnSkippedLeaseApps,
} from "./dev-leases";
import { planLinkedStarts, startLinkedCheckouts } from "./dev-links";
import {
	formatTuiInfoLines,
	hostsModeLabel,
	openDevOutput,
} from "./dev-output";
import {
	createTunnelCoordinator,
	type DevTunnelCoordinator,
} from "./dev-tunnels";
import { CliError } from "./errors";
import * as log from "./log";
import {
	type ClassifiedCliApps,
	classifyCliApps,
	unhealthyAppMessage,
} from "./port-reuse";
import { runLatePreflight, runPreflight } from "./preflight";
import {
	type DevFailureContext,
	describeAppFailure,
	describeDevFailure,
	formatRunFailure,
	type RunFailure,
} from "./run-failure";
import {
	acceptTakeover,
	initialTakeover,
	promptTakeover,
	promptUnhealthyTakeover,
	shouldOfferTakeover,
	stopRunningApps,
	type TakeoverCandidates,
	takeoverCandidates,
} from "./takeover";
import {
	assertConfiguredApps,
	seedSelectionError,
	validateDevStart,
} from "./validate-dev-start";

/** `undefined` keeps the process alive; a number is the exit code to use. */
type DevFlowExit = number | undefined;

function logSelectedAppsSummary(
	classified: ClassifiedCliApps,
	skippedNames: string[],
): void {
	const startNames = Object.keys(classified.startApps);
	const reusedNames = Object.keys(classified.reusedApps);
	const { inferredReuseNames } = classified;

	log.line();
	if (startNames.length > 0) {
		log.info(`🔧 Starting: ${joinColoredNames(startNames)}`);
	}
	if (reusedNames.length > 0) {
		log.info(`♻️  Reusing: ${joinColoredNames(reusedNames)}`);
	}
	if (inferredReuseNames.length > 0) {
		log.info(
			`ℹ Inferred reuse from busy port: ${joinColoredNames(inferredReuseNames)}`,
		);
	}
	if (skippedNames.length > 0) {
		log.info(
			`⏭️  Skipped (lease held by another run): ${joinColoredNames(skippedNames)}`,
		);
	}
}

/**
 * Keep `running` to the apps whose processes are up, for the run's signals.
 * Returns whether this phase change spawned a process.
 */
function trackRunning(
	running: Set<string>,
	name: string,
	life: AppLife,
	previous: AppLife,
): boolean {
	const spawned = life.pid !== undefined && life.pid !== previous.pid;
	if (spawned) running.add(name);
	if (life.phase === "down" && previous.phase !== "down") running.delete(name);
	return spawned;
}

/**
 * How long this run's containers are held after it exits.
 *
 * `false` means as long as the checkout exists: what `--keep-containers`
 * asks for, and what a one-shot mode like `--up-only` means by leaving them
 * up. `undefined` defers to `options.autoShutdown`.
 */
function resolveIdleTimeout(args: DevArgs): number | false | undefined {
	if (args.values["keep-containers"]) return false;
	// Before the one-shot default: `--up-only --watchdog-timeout=5` is someone
	// asking for a hold in as many words, and silently ignoring it would leave
	// the containers up forever.
	const minutes = args.values["watchdog-timeout"];
	if (minutes !== undefined) return Number.parseInt(minutes, 10) * 60_000;
	if (isOneShot(args.values)) return false;
	return undefined;
}

function seedMode(args: DevArgs): PrepareOptions["seed"] {
	if (args.values.seed) return "force";
	if (isOneShot(args.values)) return "skip";
	return "auto";
}

function prepareMode(args: DevArgs): PrepareOptions["prepare"] {
	if (args.values["up-only"]) return "containers";
	if (args.values.migrate) return "migrate";
	return "all";
}

/**
 * Hold a run until its signal aborts: the first SIGINT, SIGTERM or SIGHUP
 * does that (`listenForInterrupts`), as does the session ending.
 */
function untilAborted(signal: AbortSignal): Promise<void> {
	return new Promise<void>((resolve) => {
		if (signal.aborted) resolve();
		signal.addEventListener("abort", () => resolve(), { once: true });
	});
}

type RunCliOptions = CliOptions & {
	timer?: PhaseTimer;
	/** `args` already parsed, by `buncargo dev`. */
	parsed?: DevArgs;
};

/** What a run's signals, teardown and failure block read, filled in as it goes. */
interface DevRunState {
	/** The apps whose processes are running: a second signal waits for them. */
	readonly runningApps: Set<string>;
	readonly failureContext: DevFailureContext;
	/** Containers and migrations still running beside the apps, until `spawn()` takes them over. */
	pendingServices?: BackgroundServices;
	/** Startup reached readiness, so teardown keeps the containers for idle reuse. */
	reachedReady: boolean;
}

/**
 * Run the CLI for a dev environment. Exits the process with the run's code
 * once it ends, unless it ended because its apps did.
 */
export async function runCli<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
>(
	env: DevEnvironment<TServices, TApps>,
	options: RunCliOptions = {},
): Promise<void> {
	const code = await runDevCommand(
		env as unknown as AnyDevEnvironment,
		options,
	);
	if (code !== undefined) process.exit(code);
}

/**
 * `args` parsed, or the exit code after printing the help or why they do not
 * parse, as `buncargo dev` does: programmatic callers reach `runCli` with argv
 * of their own.
 */
async function devArgsOf(options: RunCliOptions): Promise<DevArgs | number> {
	if (options.parsed) return options.parsed;
	let args: DevArgs | undefined;
	const code = await runCommand(
		defineCommand({
			spec: DEV_SPEC,
			exits: DEV_EXITS,
			json: DEV_JSON,
			run: (parsed) => {
				assertDevArgs(parsed);
				args = parsed;
				return 0;
			},
		}),
		options.args ?? process.argv.slice(2),
	);
	return args ?? code;
}

/**
 * The dev command, from argv to the exit code. Every path out passes one
 * `finally`, which reports the timing, tears the run down once and prints a
 * failure last.
 */
async function runDevCommand(
	env: AnyDevEnvironment,
	options: RunCliOptions,
): Promise<DevFlowExit> {
	const args = await devArgsOf(options);
	if (typeof args === "number") return args;

	if (args.values.detach) {
		if (detachedRunMode() === undefined) {
			return (await import("./dev-detach")).detachDev(env.root, args.values);
		}
		// The background run re-detaching would start another, without end.
		log.error(
			"--detach reached a run that is already in the background; it was not started again.",
		);
		return 1;
	}
	for (const warning of ignoredFlagWarnings(args.values)) log.warn(warning);

	const run: DevRunState = {
		runningApps: new Set(),
		failureContext: { setupHints: [] },
		reachedReady: false,
	};
	// The first SIGINT/SIGTERM/SIGHUP aborts the run with `RunInterrupted`; a
	// second exits, unless apps are still stopping (`dev-interrupts.ts`).
	const interrupts = listenForInterrupts({
		clock: MONOTONIC_CLOCK.now,
		stopping: () => [...run.runningApps],
		warn: (apps) => {
			const names = apps.join(", ");
			log.warn(
				`Still stopping ${names}: an app can take its stopGraceMs to save data. Ctrl-C again to exit without waiting, which can lose that data.`,
			);
		},
		forceExit: (code) => {
			// After the TUI's own `exit` handler, which leaves its screen.
			process.once("exit", () => {
				log.errorNow("Interrupted again: exiting before cleanup finished.", [
					"The next `buncargo dev` here replaces anything left running; the containers wait out their idle hold.",
				]);
			});
			process.exit(code);
		},
	});
	const controller = new AbortController();
	interrupts.signal.addEventListener(
		"abort",
		() => controller.abort(interrupts.signal.reason),
		{ once: true },
	);
	// A throw or rejection nothing caught ends the run the way a failure
	// does: its apps stopped and the teardown awaited. Unhandled, it would
	// kill this process and leave every app running.
	let crash: { error: unknown } | undefined;
	const onCrash = (error: unknown) => {
		crash ??= { error };
		controller.abort(error);
	};
	process.on("uncaughtException", onCrash);
	process.on("unhandledRejection", onCrash);

	const ownTimer =
		options.timer ??
		(timingRequested(args.values)
			? createPhaseTimer({ json: args.values["timing-json"] })
			: createNoopPhaseTimer());
	// A detached run's breakdown also goes to its report, for the
	// `dev --detach --timing` waiting on it.
	const timer =
		detachedRunMode() === undefined
			? ownTimer
			: (await import("./dev-detach")).reportingDetachedTiming(
					ownTimer,
					env.root,
				);

	let activeEnv = env;
	let tunnels: DevTunnelCoordinator | undefined;
	let connect: DevConnect | undefined;
	let exitCode: DevFlowExit;
	let failure: RunFailure | undefined;

	// Registered outer-to-inner so close() unwinds LIFO: drain background
	// services, tear down incomplete boot, report timing, release hosts/tunnels/
	// leases/run, print any failure last, then detach signal & crash listeners.
	const commandScope = new ResourceScope();
	commandScope.defer(() => {
		interrupts.dispose();
		process.off("uncaughtException", onCrash);
		process.off("unhandledRejection", onCrash);
	});
	commandScope.defer(() => {
		// Last, after teardown's own messages: agents read `dev | tail`.
		if (failure) {
			const { message, hints } = formatRunFailure(failure);
			log.errorNow(message, hints);
		}
	});
	commandScope.defer(() => teardown(activeEnv, tunnels, connect));
	commandScope.defer(() => {
		// A run interrupted before it was ready ends here too; its breakdown
		// is the one `--timing` was asked for.
		timer.report();
	});
	commandScope.defer(async () => {
		if (failure && !run.reachedReady && !isOneShot(args.values)) {
			await internalsOf(activeEnv).teardownFailedBoot();
		}
	});
	commandScope.defer(() => run.pendingServices?.interrupt());

	try {
		await timer.run(async () => {
			const requestedProfile = args.values.profile;
			if (requestedProfile !== undefined) {
				// Validate profile existence with hints inside `try` so listeners and
				// detached failure reports still settle cleanly on an unknown profile.
				selectProfileApps(env, requestedProfile);
				const envInternals = internalsOf(env);
				if (envInternals.activeProfile !== requestedProfile) {
					activeEnv = envInternals.withProfile(requestedProfile);
				}
			}

			// Explicitly named apps (also programmatic `runCli(env, { args: ["firebase"] })`)
			// and `seed.afterApps` for `--seed` stay in `activeApps` even when the
			// profile omits them.
			const explicitApps = requestedApps(args);
			const activeInternals = internalsOf(activeEnv);
			const requiredActiveApps =
				explicitApps ??
				(args.values.seed && activeInternals.config.seed?.afterApps?.length
					? [
							...(activeInternals.activeApps ?? []),
							...activeInternals.config.seed.afterApps,
						]
					: undefined);
			if (
				requiredActiveApps !== undefined &&
				activeInternals.activeApps !== undefined &&
				requiredActiveApps.some((app) => !activeInternals.activeApps?.has(app))
			) {
				activeEnv = activeInternals.withOnlyApps(requiredActiveApps);
			}

			tunnels = createTunnelCoordinator(
				activeEnv,
				startPublicTunnels,
				controller.signal,
			);

			const runsApps =
				!isOneShot(args.values) && !args.values.down && !args.values.reset;
			const tokens = runsApps ? connectTokens() : [];
			// Loaded only to share: most runs have no token.
			if (tokens.length > 0) {
				const { createDevConnect } = await import("./dev-connect");
				connect = createDevConnect(tokens);
			}

			exitCode = await runDevFlow(activeEnv, args, run, {
				watchdog: options.watchdog ?? true,
				tunnels,
				connect,
				timer,
				signal: controller.signal,
			});
			// A run that only held services returns normally from the abort.
			if (crash) throw crash.error;
		});
	} catch (thrown) {
		const error = crash ? crash.error : thrown;
		controller.abort(error);
		exitCode = 1;
		// The prompt re-raises SIGINT, which arrives after this.
		if (error instanceof PromptInterruptedError) interrupts.promptInterrupted();
		if (interrupts.exitCode() === undefined) {
			failure = describeDevFailure(error, run.failureContext);
		}

		if (failure && detachedRunMode() !== undefined) {
			const { appendDetachedReport } = await import("./dev-detach");
			appendDetachedReport(activeEnv.root, "failures", [failure]);
		}
	} finally {
		await commandScope.close();
	}

	// 128 + the signal however an interrupted run ended: one that only held
	// services or tunnels returns normally from the signal.
	return interrupts.exitCode() ?? exitCode;
}

/** The environment's named hosts, with the switch its internals hold. */
function namedHostsOf(
	env: Pick<AnyDevEnvironment, "root" | "hosts" | "ports">,
): NamedHostsTarget {
	return {
		root: env.root,
		hosts: env.hosts,
		ports: env.ports,
		setNamedHostsActive: internalsOf(env).setNamedHostsActive,
	};
}

async function teardown(
	env: AnyDevEnvironment,
	tunnels: DevTunnelCoordinator | undefined,
	connect: DevConnect | undefined,
): Promise<void> {
	await flushRunPatches(env);
	const warnings: string[] = [];
	const scope = new ResourceScope();
	scope.deferParallel([
		() => tunnels?.stop(),
		() => connect?.stop(),
		async () => {
			warnings.push(...(await releaseNamedHosts(namedHostsOf(env))));
		},
		() => releaseLeases(env.sessionId),
		// Releases rather than withdraws: a run that owns containers leaves
		// its entry behind, because that entry is what tells the sweep the
		// containers may still be reused and for how long. A run with none
		// is withdrawn outright, there being nothing to come back for.
		() => env.releaseRun(),
	]);
	await scope.close(
		{ ok: true },
		{
			onError: (error) => {
				const reasons =
					error instanceof AggregateError ? error.errors : [error];
				for (const reason of reasons) {
					log.warn(`Cleanup failed: ${String(reason)}`);
				}
			},
		},
	);

	for (const warning of warnings) log.warn(warning);
}

/** Ask, or refuse without a terminal, before `--reset` or `--down --all`. */
async function confirmDestructiveMode(
	env: { projectName: string },
	args: DevArgs,
): Promise<void> {
	const gate = destructiveModeGate(args.values, {
		interactive: isInteractive(),
		ci: isCI(),
	});
	if (gate === "run") return;

	const what = args.values.reset
		? `--reset removes ${env.projectName}'s volumes, including its database.`
		: "--down --all stops every buncargo environment you started on this machine, including other checkouts' runs.";
	await typedSwitch(gate, {
		refuse: () => {
			throw new CliError(`${what} Refusing without a terminal.`, [
				"Pass --yes if that is really what you want.",
			]);
		},
		confirm: async () => {
			const confirmed = await askConfirm([`  ${what}`, "  Continue? [y/N]"]);
			if (!confirmed) throw new CliError("Cancelled.");
		},
	});
}

/**
 * The classification once the takeover moved `taken` here: started, no longer
 * reused. Its `portOwners` are gone: stopping the servers outdated them.
 */
export function withTakenOver(
	classified: Readonly<ClassifiedCliApps>,
	taken: { names: readonly string[]; apps: Record<string, ResolvedApp> },
): ClassifiedCliApps {
	const moved = new Set(taken.names);
	return {
		startApps: { ...classified.startApps, ...taken.apps },
		reusedApps: Object.fromEntries(
			Object.entries(classified.reusedApps).filter(
				([name]) => !moved.has(name),
			),
		),
		inferredReuseNames: classified.inferredReuseNames.filter(
			(name) => !moved.has(name),
		),
		unhealthy: classified.unhealthy.filter((app) => !moved.has(app.name)),
	};
}

/**
 * What a run does once its leases are taken: spawn its apps, `hold` what it
 * has (services, tunnels it opens, sharing) until it is told to stop, end
 * because every selected app already runs elsewhere, or refuse because a
 * lease held elsewhere left it with nothing at all.
 */
export function decideSpawn(input: {
	startNames: readonly string[];
	reusedNames: readonly string[];
	leaseSkips: number;
	servicesOnly: boolean;
	pendingTunnels: boolean;
	sharing: boolean;
}): "spawn" | "hold" | "already-running" | "refuse" {
	if (input.startNames.length > 0) return "spawn";
	const keepsOpen = input.pendingTunnels || input.sharing;
	const leaseLeftNothing =
		input.leaseSkips > 0 && input.reusedNames.length === 0;
	if (leaseLeftNothing && !keepsOpen) return "refuse";
	if (input.servicesOnly || keepsOpen) return "hold";
	return "already-running";
}

/**
 * The dev command flow. Returns an exit code for the one-shot modes and
 * `undefined` when the caller should simply return. Failures throw
 * `CliError`; the caller reports them and tears the run down.
 */
async function runDevFlow(
	env: AnyDevEnvironment,
	args: DevArgs,
	run: DevRunState,
	options: {
		watchdog: boolean;
		tunnels: DevTunnelCoordinator;
		connect: DevConnect | undefined;
		timer: PhaseTimer;
		signal: AbortSignal;
	},
): Promise<DevFlowExit> {
	const { tunnels, connect, timer, signal } = options;
	const { failureContext } = run;
	const pipeline = internalsOf(env);
	const { config } = pipeline;
	const oneShot = isOneShot(args.values);
	// Loaded only in the background run that reports to `dev --detach`.
	const detached =
		detachedRunMode() !== undefined ? await import("./dev-detach") : undefined;

	await confirmDestructiveMode(env, args);

	if (args.values.down && args.values.all) {
		const { stopAllBuncargoEnvironments } = await import("./stop-all");
		await stopAllBuncargoEnvironments(availableContainerRuntimes());
		return 0;
	}

	if (args.values.down || args.values.reset) {
		env.logInfo();
		// The containers come first: a registry that cannot be rewritten must
		// not leave them running, and its own message says how to fix it.
		try {
			await removeHostRoutes(routesDownRemoves(env.root));
		} catch (error) {
			const message = `Left this checkout's service routes in ${getRoutesPath()}: ${getErrorMessage(error)}`;
			log.warn(message);
		}
		// `--reset` was confirmed for exactly this; `--down` keeps services
		// another live run uses, and says so.
		await env.stop({
			removeVolumes: args.values.reset,
			force: args.values.reset,
			signal,
		});
		return 0;
	}

	const selectedAppNames = selectDevApps(env, args);

	const plan = planStart(env.apps, env.services, {
		onlyApps: selectedAppNames,
	});
	const appsForDev = plan.apps;
	const spawnsApps = Object.values(appsForDev).some(
		(app) => app.devCommand !== false,
	);
	validateDevStart(
		env,
		args,
		appsForDev,
		plan.requiredServiceKeys,
		config.seed,
	);
	// What `dev --detach` waits for, which only this run knows: it never
	// loads the config itself.
	detached?.recordDetachedReport(env.root, { expectApps: spawnsApps });

	const afterAppsSeedRun =
		args.values.seed && (config.seed?.afterApps?.length ?? 0) > 0;
	const checkingLinks =
		prepareMode(args) === "all" && Object.keys(config.links ?? {}).length > 0;
	const withLinks = args.values["with-links"] && checkingLinks;
	const prepareOptions: PrepareOptions = {
		watchdog: options.watchdog && !afterAppsSeedRun,
		signal,
		wait: true,
		// The seed overlaps the apps only in a run that spawns them; `--seed`
		// with `seed.afterApps` also spawns its prerequisite apps below.
		startServers: !oneShot || afterAppsSeedRun,
		seed: seedMode(args),
		prepare: prepareMode(args),
		onPhase: timer.record,
		onlyApps: selectedAppNames,
		autoStartDocker: args.values["no-docker-autostart"] ? false : undefined,
		// The dev servers below run their dev commands in CI too.
		productionBuild: false,
		// Checked below instead, before anything with a side effect.
		checkLinks: !checkingLinks,
		// Only the CLI knows the hold its flags ask for. Claimed whether or
		// not a watchdog is wanted: the claim is what says the containers are
		// somebody's, and the registry has to say so either way.
		claim: {
			idleTimeoutMs: resolveIdleTimeout(args),
			defaultIdleTimeoutMs: WATCHDOG_IDLE_TIMEOUT_MS,
		},
	};

	// Fired now, awaited before named hosts and the claim: an expired
	// Infisical session stops the run before any container or app starts, with
	// the login to run, instead of hanging inside every app's own loader. It
	// overlaps the checks and preflight; `prepare()` and the apps reuse its
	// token.
	const secretsSession = pipeline.secretsSession(prepareOptions);
	void secretsSession.catch(() => {});

	// Before anything is started: a missing generated file fails here with its
	// fix, instead of deep inside whichever app imports it first. Only the fast
	// checks: this runs on every start in every worktree.
	if (!oneShot) {
		const checks = allChecks(env, config.setupChecks, {
			egressGuardEnabled: config.egressGuard?.enabled,
			tasks: config.tasks,
		}).filter((check) => check.fast !== false);
		const failed = (
			await timer.measure("checks", () =>
				runChecks(checks, buildCheckContext(env, pipeline)),
			)
		).filter((result) => !result.ok);
		// The steps below take no signal: a Ctrl-C during one is seen at the
		// next boundary, before anything else starts.
		signal.throwIfAborted();
		const warnings = describeCheckFailures(failed.filter(isWarning));
		for (const line of warnings) log.warn(line);
		// Repeated with a failure, at the end, which is where it is read.
		failureContext.setupHints = warnings;
		detached?.recordDetachedReport(env.root, { setupHints: warnings });
		const errors = failed.filter((result) => !isWarning(result));
		if (errors.length > 0) throw checkFailureError(errors);
		await timer.measure("preflight", () =>
			runPreflight(env, config.preflight, Object.keys(appsForDev)),
		);
		signal.throwIfAborted();
	}

	// Cross-repo links: checked before any side-effecting step (`--replace-stale`,
	// port allocation, named-hosts activation, interactive prompts).
	let linkWarnings: readonly string[] = [];
	const resolveLinks = async () =>
		(await resolveLiveLinksAsync(env.root, config.links)).inspections;
	/**
	 * `--with-links`: start the linked checkouts `phase` plans that are not
	 * running, saying so on the run's output once it has one. Whether any were.
	 */
	const startLinks = async (
		inspections: readonly LinkInspection[],
		phase: "before" | "after",
		linkSignal: AbortSignal,
		output?: RunOutput,
	): Promise<boolean> => {
		const targets = planLinkedStarts(inspections, config.links, phase);
		if (targets.length === 0) return false;

		const say = (text: string, raw: string, level?: "warn") => {
			if (output) output.announce("buncargo", text, { raw, level });
			else if (level === "warn") log.warn(text);
			else log.line(raw);
		};
		const adjective = phase === "before" ? "required linked" : "linked";
		await startLinkedCheckouts(targets, {
			signal: linkSignal,
			onStart: ({ name, targetRoot, profile }) => {
				const profileSuffix = profile ? ` (--profile=${profile})` : "";
				const text = `Starting ${adjective} repo "${name}" in ${targetRoot}${profileSuffix}...`;
				say(text, formatStep(`🔗 ${text}`));
			},
			onDone: ({ name }) => {
				const text = `Linked repo "${name}" is up`;
				say(text, formatDone(text));
			},
			onWarning: (message) => {
				say(message, formatWarn(message), "warn");
				detached?.appendDetachedReport(env.root, "linkWarnings", [message]);
			},
		});
		return true;
	};

	if (checkingLinks) {
		let inspections = await resolveLinks();
		const startedUpstream =
			withLinks && (await startLinks(inspections, "before", signal));
		if (startedUpstream) inspections = await resolveLinks();
		const issues = linkStartupIssues(inspections);
		linkWarnings = issues.warnings;
		for (const warning of linkWarnings) log.warn(warning);
		detached?.appendDetachedReport(env.root, "linkWarnings", linkWarnings);
		if (issues.errors.length > 0) {
			throw new CliError(issues.errors.join("\n"));
		}
	}

	connect?.plan(appsForDev, plan.requiredServiceKeys, env.services);
	if (connect && !connect.active) {
		log.info("No selected endpoints to share through frp.");
	}

	// Before the ports are allocated: a stale stack still holding them would
	// move this checkout's block, or fail the service preflight.
	// Removing a stack cannot be undone by a retry, so the secrets session
	// settles first. Allocating below overlaps it: a retry just redoes it.
	if (args.values["replace-stale"]) {
		await timer.measure("secrets session", () => secretsSession);
		await timer.measure("stale stacks", () =>
			replaceStaleStacksOn(
				containerRuntimeForEnv(env),
				{ root: env.root, projectPrefix: env.projectPrefix },
				Object.values(env.ports),
				{ signal },
			),
		);
	}
	await env.prepareStartAsync(selectedAppNames, undefined, signal);
	detached?.recordDetachedReport(env.root, { portOffset: env.portOffset });
	const hasServices = plan.requiredServiceKeys.length > 0;

	await timer.measure("secrets session", () => secretsSession);

	// Held rather than printed: a run that takes over another one activates a
	// second time, and only that attempt describes the URLs the banner prints.
	let hostsWarnings = oneShot
		? []
		: await timer.measure("hosts", () =>
				activateNamedHosts(
					namedHostsOf(env),
					{ enabled: !args.values["no-hosts"], signal },
					machineNamedHostsDeps,
				),
			);
	// After named hosts, which owns the first-run prompt slot on a fresh
	// machine, and before the containers, so a question cannot land in the
	// middle of startup output.
	if (!oneShot) {
		signal.throwIfAborted();
		await offerMenuBarApp(signal);
	}
	// Kept for the TUI, which covers the scrollback they were printed in.
	const printedHostsWarnings: string[] = [];
	const flushHostsWarnings = (): void => {
		for (const warning of hostsWarnings) log.warn(warning);
		printedHostsWarnings.push(...hostsWarnings);
		// `dev --detach` repeats them: the fallback to localhost:port is
		// otherwise silent.
		detached?.appendDetachedReport(env.root, "hostsWarnings", hostsWarnings);
		hostsWarnings = [];
	};
	signal.throwIfAborted();
	// What preparation says about the run before its output opens (the
	// watchdog not starting): printed now, and kept for the run's log and the
	// TUI.
	const earlyReports: { message: string; problem: boolean }[] = [];
	pipeline.notify((message, problem) => {
		earlyReports.push({ message, problem });
		(problem ? log.warn : log.info)(message);
	});
	const prepared = await pipeline.prepare(prepareOptions);
	run.pendingServices = prepared.servicesReady;
	const overlapSeed = prepared.seed.kind === "overlap";
	/** Waits out services still coming up beside the apps, for a run that spawns none. */
	const awaitServices = async () => {
		if (!prepared.servicesReady) return;
		await withSignal(prepared.servicesReady.promise, signal);
		run.pendingServices = undefined;
	};

	const runtime = hasServices ? containerRuntimeForEnv(env) : undefined;
	const classify = (apps: Record<string, ResolvedApp>) =>
		classifyCliApps(apps, env.ports, {
			signal,
			waitForServer: (url, timeout) =>
				withSignal(env.waitForServer(url, timeout), signal),
			context: { root: env.root, projectName: env.projectName },
			runtime,
			portMode: env.portMode,
			skipContainers: !hasServices,
		});
	let classifiedApps: ClassifiedCliApps = oneShot
		? { startApps: {}, reusedApps: {}, inferredReuseNames: [], unhealthy: [] }
		: await timer.measure("app ports", () => classify(appsForDev));

	// Whatever is taken over below, by whichever rule: its lease follows.
	let takeover = initialTakeover(args.values.takeover && !oneShot);
	async function takeOver(candidates: TakeoverCandidates) {
		// Never begun once interrupted: it kills the other run's servers, and
		// an interrupted run would not start them here.
		signal.throwIfAborted();
		takeover = acceptTakeover(takeover, candidates.names);
		log.line();
		await stopRunningApps(candidates.names, env.ports, {
			root: env.root,
			apps: candidates.apps,
			runtime,
			skipContainers: !hasServices,
		});
		hostsWarnings = await activateNamedHosts(
			namedHostsOf(env),
			{
				enabled: !args.values["no-hosts"],
				signal,
				takeover: candidates.names,
			},
			machineNamedHostsDeps,
		);
		classifiedApps = withTakenOver(classifiedApps, candidates);
	}
	// Explicit takeover precedes public URL inheritance as well as private URL acquisition.
	if (takeover.kind === "all") {
		const candidates = takeoverCandidates(classifiedApps.reusedApps, env.ports);
		if (candidates.names.length) await takeOver(candidates);
	}

	// A sibling run's server failing its health check is not worth reusing:
	// replace it through the takeover, which also reclaims its named hosts.
	// A detached run has no terminal to ask, as with `stop`.
	const [firstUnhealthy] = classifiedApps.unhealthy;
	if (firstUnhealthy) {
		const unhealthy = classifiedApps.unhealthy;
		const candidates = takeoverCandidates(
			Object.fromEntries(
				unhealthy.flatMap(({ name }) => {
					const app = classifiedApps.reusedApps[name];
					return app ? [[name, app]] : [];
				}),
			),
			env.ports,
		);
		const replaceable =
			!oneShot && candidates.names.length === unhealthy.length;
		const accepted =
			replaceable &&
			(unhealthy.every((app) => app.detached) ||
				(isInteractive() && (await promptUnhealthyTakeover(candidates.names))));
		if (!accepted) {
			throw new CliError(
				unhealthyAppMessage(firstUnhealthy),
				replaceable
					? ["Pass --takeover to stop it and run here instead."]
					: ["Stop the existing process or free the port."],
			);
		}
		await takeOver(candidates);
	}

	// Never in a one-shot mode, which says it ignores the flag (`ignoredFlagWarnings`).
	if (exposeRequested(args.values)) {
		await tunnels.planExpose({
			exposeValue: exposeTargets(args.values),
			appNames: new Set(Object.keys(appsForDev)),
			serviceNames: new Set(plan.requiredServiceKeys),
			reusedAppNames: new Set(Object.keys(classifiedApps.reusedApps)),
		});
	}

	// The modes below exit before the takeover, so nothing is going to retry
	// the activation for them and their warnings are already final.
	if (oneShot) flushHostsWarnings();

	if (args.values.migrate) {
		env.logInfo(undefined, undefined, plan);
		log.line();
		log.success("Migrations applied successfully");
		return 0;
	}

	if (args.values.seed) {
		if (prepared.seed.kind === "after-apps") {
			const { apps } = prepared.seed;
			await seedWithItsApps(env, run, prepared, apps, {
				classify,
				timer,
				signal,
			});
			return seedingComplete();
		}
		return reportCliSeed(
			env,
			config.seed,
			prepared.seed,
			plan.requiredServiceKeys,
			appsForDev,
		);
	}

	if (args.values["up-only"]) {
		env.logInfo(undefined, undefined, plan);
		log.line();
		log.success("Containers started. Environment ready.");
		log.line();
		return 0;
	}

	classifiedApps = {
		...classifiedApps,
		startApps: startableApps(classifiedApps.startApps, false),
	};
	// Services and no app buncargo runs: the containers are the run. It holds
	// them until Ctrl-C like any other run, rather than releasing them to the
	// idle hold the moment they are up.
	const servicesOnly = hasServices && !spawnsApps;

	// Decided before the summary and the banner, so both describe what this run
	// ends up doing rather than a reuse the takeover is about to undo.
	const running = takeoverCandidates(classifiedApps.reusedApps, env.ports);
	const offerTakeover = shouldOfferTakeover({
		decision: takeover,
		nothingToSpawn: Object.keys(classifiedApps.startApps).length === 0,
		candidates: running.names.length,
		pendingTunnels: tunnels.hasPendingTargets(),
		inheritsPublicUrls: tunnels.inheritsPublicUrls(),
		sharing: connect?.active === true,
	});
	const askTakeover = offerTakeover && isInteractive();
	if (askTakeover) {
		// A seed or `--with-links` still has to run here, and attaching would
		// skip it (or a takeover would run the seed twice), so those keep the
		// prompt. Loaded lazily so other startups pay nothing for it.
		const attachModule =
			tuiMode(args.values) !== "off" && !overlapSeed && !withLinks
				? await import("./dev-attach")
				: undefined;
		// An after-apps seed does not keep it: the run it attaches to took that
		// seed on once its apps were ready, as this run would have.
		const existingRun = await attachModule?.findAttachableRun(
			env.root,
			running.names,
			env,
			prepared.seed,
		);
		if (attachModule && existingRun) {
			await awaitServices();
			// Watching is not running: the claim goes while this run watches, so
			// readers that take a checkout's newest run (`wait --seed`, `env`)
			// read the run doing the work. It comes back the moment that run
			// ends, before the idle hold could take the containers, and on `t`.
			await env.releaseRun();
			const claimAgain = async () => {
				if (hasServices)
					await env.claimRun({ ...prepareOptions.claim, signal });
			};
			const outcome = await attachModule.attachToExistingRun({
				env,
				run: existingRun,
				serviceKeys: plan.requiredServiceKeys,
				links: () => pipeline.inspectLinks(),
				egressGuard: config.egressGuard,
				onRunEnded: claimAgain,
				// Why a URL is `localhost:port`, in its Overview; the scrollback gets
				// them on `q`, and `t` activates the hosts again and says its own.
				warnings: [...hostsWarnings, ...linkWarnings],
				signal,
				terminal: { stdin: process.stdin, stdout: process.stdout },
			});
			if (outcome === "quit") {
				flushHostsWarnings();
				return undefined;
			}
			// Whatever happened to the containers while this run only watched
			// (a `buncargo stop` downs them once no claim is left), the apps
			// start against services claimed, up and watched again.
			if (hasServices) {
				await pipeline.prepare({
					...prepareOptions,
					prepare: "containers",
					seed: "skip",
					onPhase: undefined,
				});
			}
			await takeOver(running);
		} else if (await promptTakeover(running.names)) {
			await takeOver(running);
		}
	}

	flushHostsWarnings();

	// Leases before anything spawns, then the run's entry: a refused lease
	// ends this run, and the registry should never show it as starting. A
	// skipped one (an `essential: false` app, the Shopify CLI) leaves the
	// spawn set here, so the summary, the banner and the registry describe
	// the run that actually happens, and says why where it can be seen.
	// Published after the takeover has been decided: before it, the app
	// classification still describes a reuse the takeover is about to undo,
	// and `env.urls` may still hold the localhost fallback from the refused
	// first activation.
	signal.throwIfAborted();
	// Wave 1 reuses the classification's port snapshot unless something since
	// may have aged it: tunnels looked up, a takeover asked about, or a lease,
	// which `claimApps` may ask about or stop another run's app for.
	const portOwnersAged =
		exposeRequested(args.values) ||
		askTakeover ||
		Object.values(classifiedApps.startApps).some(
			(app) => app.exclusive !== undefined,
		);
	const portOwners = portOwnersAged ? undefined : classifiedApps.portOwners;
	const claimed = await pipeline.claimApps(prepared, {
		apps: classifiedApps.startApps,
		reused: classifiedApps.reusedApps,
		attached: args.values.attach,
		leasePolicy: cliLeasePolicy({ takeover: () => takeover }),
		signal,
	});
	const leaseSkips = claimed.skipped;
	classifiedApps = { ...classifiedApps, startApps: claimed.apps };
	const runApps = new Set([
		...Object.keys(classifiedApps.startApps),
		...Object.keys(classifiedApps.reusedApps),
	]);
	const next = decideSpawn({
		startNames: Object.keys(classifiedApps.startApps),
		reusedNames: Object.keys(classifiedApps.reusedApps),
		leaseSkips: leaseSkips.length,
		servicesOnly,
		pendingTunnels: tunnels.hasPendingTargets(),
		sharing: connect?.active === true,
	});
	const [firstSkip] = leaseSkips;
	if (next === "refuse" && firstSkip) {
		throw new CliError(
			`Nothing to start: ${firstSkip.key} is in use by another run.`,
			leaseHints(firstSkip),
		);
	}
	warnSkippedLeaseApps(leaseSkips);

	connect?.start(env.sessionId);

	// Deliberately not awaited, and only after the run is on disk: an app that
	// cannot read this registry has something to read the moment it updates,
	// and a GitHub round trip never sits between the user and their servers.
	void checkMenuBarAppUpdate(signal);

	logSelectedAppsSummary(
		classifiedApps,
		leaseSkips.map((skip) => skip.app),
	);

	if (!exposeRequested(args.values)) {
		env.logInfo(undefined, undefined, {
			appNames: [...runApps],
			requiredServiceKeys: plan.requiredServiceKeys,
		});
	}

	if (next === "already-running") {
		await awaitServices();
		if (overlapSeed || prepared.seed.kind === "after-apps") {
			assertSeedSucceeded(
				await timer.measure("seed", () => env.runSeed({ signal })),
			);
		}

		if (withLinks) await startLinks(await resolveLinks(), "after", signal);

		log.success("Selected apps are already running. Nothing to start.");
		if (running.names.length > 0 && !askTakeover) {
			log.hint("Pass --takeover to stop them and run here instead.");
		}
		return undefined;
	}

	const holds = next === "hold";
	const appsElapsed = startTimer();
	const recordFirstSpawn = once(() =>
		timer.record("entry to first app spawn", timer.elapsedMs()),
	);
	const reactiveTaskNames = Object.keys(
		selectReactiveTasks(
			config.tasks,
			runApps,
			new Set(plan.requiredServiceKeys),
		),
	);
	// A run that left apps out can take them on later (the TUI's `r`, `buncargo
	// restart` / `buncargo start`): every app it left out. A run that spawns
	// nothing has no session to take one on.
	const leftOut = holds ? [] : leftOutApps(env.apps, runApps);
	detached?.recordDetachedReport(env.root, { notStarted: leftOut });
	// A restart of one of these empties its data: the run seeds it again. So
	// does one of an app the seed needs while the seed runs, which stops it.
	const reseeding = reseedingApps(prepared.seed, env.apps);
	let seedRuns: Pick<SeedRuns, "rerunsAfterRestart"> | undefined;
	const reseed = config.seed
		? {
				command: config.seed.command,
				reruns: (app: string) =>
					seedRuns?.rerunsAfterRestart(app) ?? reseeding.includes(app),
			}
		: undefined;
	const view = await openDevOutput(env, classifiedApps.startApps, {
		tui: tuiMode(args.values),
		tasks: reactiveTaskNames,
		leftOut,
		allApps: env.apps,
		profile: pipeline.activeProfile,
		reseed,
		info: (output) =>
			formatTuiInfoLines({
				projectName: env.projectName,
				root: env.root,
				portOffset: env.portOffset,
				profile: pipeline.activeProfile,
				hostsMode: hostsModeLabel(env.hosts),
				egressGuard: config.egressGuard,
				ports: env.ports,
				urls: env.urls,
				loopbackUrls: env.loopbackUrls,
				publicUrls: env.publicUrls,
				serviceKeys: plan.requiredServiceKeys,
				appNames: [...new Set([...runApps, ...leftOut])],
				reusedNames: new Set(Object.keys(classifiedApps.reusedApps)),
				leftOutNames: new Set(leftOut),
				taskNames: reactiveTaskNames,
				urlFor: (app) => environmentOpenUrl(env, app),
				output,
				links: pipeline.inspectLinks(),
			}),
	});
	failureContext.output = view.output;
	// What preparation said before this output opened goes to the run's log and
	// the TUI's Overview. Stream mode printed it already.
	for (const { message, problem } of earlyReports) {
		view.output.event("buncargo", message, problem ? "error" : undefined);
	}

	// A service container stopping under the run: in the run's log, the TUI's
	// Overview, and on the terminal in stream mode, where events are not printed.
	pipeline.notify((message, problem) => {
		const raw = problem ? formatWarn(message) : formatStep(message);
		const level = problem ? "error" : undefined;
		view.output.announce("buncargo", message, { raw, level });
	});
	// An app that falls over is often the first sign its database was removed
	// under it; say who did, once, rather than leave a refused connection.
	let lossCheck: "due" | "asking" | "done" = hasServices ? "due" : "done";
	const explainLoss = async () => {
		if (lossCheck !== "due") return;
		lossCheck = "asking";
		const loss = await env.explainMissingContainers();
		lossCheck = loss ? "done" : "due";
		if (loss) view.output.event("buncargo", loss, "warn");
	};
	/** The apps this run has started, late ones included; its output lists tasks too. */
	const startedApps = () =>
		[...view.output.states.keys()].filter((name) => name in env.apps);

	return withScope(
		async (viewScope) => {
			viewScope.defer(() => view.stop());
			// First, so teardown's messages land on the user's own screen.
			viewScope.defer(() => pipeline.reportTo(TERMINAL_OUTPUT));

			// After every prompt and the banner, which stay in the scrollback, and
			// never for a run already interrupted.
			signal.throwIfAborted();
			view.start();
			// Route progress lines (such as overlapping migrations and post-app seed status)
			// through RunOutput while the view is active so they never write raw text over the TUI.
			pipeline.reportTo({
				log: (line) =>
					view.output.announce("buncargo", stripTerminalOutput(line).trim(), {
						raw: line,
					}),
				commandLine: (line) => view.output.line("buncargo", line),
			});
			// The TUI covers that scrollback: repeat why an app is missing, and why
			// the URLs are `localhost:port`, in its Overview (events are not
			// printed again in stream mode).
			for (const warning of printedHostsWarnings) {
				view.output.event("buncargo", warning, "warn");
			}
			for (const warning of linkWarnings) {
				view.output.event("buncargo", warning, "warn");
			}
			for (const skip of leaseSkips) {
				for (const line of leaseSkipLines(skip)) {
					view.output.event(skip.app, line, "warn");
				}
			}

			const publishSource = {
				sessionId: env.sessionId,
				urls: env.urls,
				loopbackUrls: env.loopbackUrls,
				publicUrls: env.publicUrls,
				hosts: env.hosts,
				apps: env.apps,
				details: env.details,
				exportedEnv: (selection?: {
					apps?: readonly string[];
					services?: readonly string[];
					production?: boolean;
				}) =>
					pipeline.exportedEnv({
						apps: [...new Set([...Object.keys(appsForDev), ...startedApps()])],
						services: plan.requiredServiceKeys,
						production: false,
						...selection,
					}),
			};

			run.pendingServices = undefined;
			await pipeline.spawn(claimed, {
				signal,
				initialPortOwners: portOwners,
				prepare: holds
					? async (sessionSignal) => {
							await tunnels.openOwnedTunnels(sessionSignal);
							void recordAppUrls(publishSource, Object.keys(appsForDev));
						}
					: undefined,
				onSeedReady: () => {
					if (!holds) {
						view.output.announce("buncargo", "All servers ready", {
							raw: formatDone("All servers ready"),
						});
					}
				},
				stayOpen: holds ? untilAborted : undefined,
				onReady: async (readySignal) => {
					run.reachedReady = true;
					if (!holds) timer.record("app readiness", appsElapsed());
					timer.report();
					if (servicesOnly) {
						log.success("Services ready. Press Ctrl-C to end the run.");
					}
					if (withLinks) {
						// Flush our `ready` app rows before launching downstream companions
						// that list this checkout as `required: true`. In the background:
						// this run is up whether or not they start.
						await flushRunPatches(env);
						const inspections = await resolveLinks();
						viewScope.fork(
							(linkSignal) =>
								startLinks(inspections, "after", linkSignal, view.output),
							{ parent: readySignal ?? signal },
						);
					}
				},
				attach: args.values.attach,
				extraArgs: [...args.passthrough],
				output: view.output,
				waitForExit: true,
				reseedAfterRestart: reseeding,
				onSeedRuns: (runs) => {
					seedRuns = runs;
				},
				onSignal: () => {
					// Teardown releases again and reports a failure that stays.
					void env
						.releaseRun()
						.catch((error) =>
							log.warn(
								`Could not release this run in ~/.buncargo/runs.json: ${String(error)}. Retrying as the run ends.`,
							),
						);
				},
				// A developer's other apps should not go down with one that
				// never came up; `ci` and library starts keep failing the run.
				keepOthersOnFailure: env.onAppFailure !== "stop-run",
				watch: !args.values["no-watch"],
				onAppPhase: async (name, life, previous) => {
					if (trackRunning(run.runningApps, name, life, previous)) {
						recordFirstSpawn();
					}
					const failure = life.end?.failure;
					const newFailure = failure !== previous.end?.failure;
					// Never came up while the rest goes on: recorded before the
					// registry says it failed, which `dev --detach` waits on.
					const sparedFailure =
						newFailure &&
						failure?.kind === "not-ready" &&
						life.standing !== "essential";
					if (sparedFailure) {
						detached?.appendDetachedReport(env.root, "failures", [
							describeAppFailure({
								app: name,
								reason: failure.message,
								tail: view.output.tail(name),
								setupHints: failureContext.setupHints,
							}),
						]);
					}

					// A non-zero code is the app falling over.
					const exit = life.end?.exit;
					const newExit = life.phase === "down" && exit !== previous.end?.exit;
					if (newExit && exit?.code) void explainLoss();
					// Activation claimed the first spawn's route; a restart claims
					// it again in case a takeover moved it away and its run ended.
					// Done before the new process spawns: its config reads its URL
					// from the registry as it loads (`getEnvVar`).
					if (life.phase === "restarting" && previous.phase !== "restarting") {
						const warning = await reclaimAppRoute(env, name);
						if (warning) view.output.event(name, warning, "warn");
					}
				},
				onAfterWave1: async (signal) => {
					await timer.measure("tunnels", () =>
						tunnels.openOwnedTunnels(signal),
					);
					void recordAppUrls(publishSource, Object.keys(appsForDev));
				},
				onCapture: async (app, captured) => {
					void recordRunCapture(publishSource, app, captured);
				},
				// Nothing to wait for without --expose, so needsPublicUrls apps
				// join wave 1 and get health-checked like everything else.
				deferPublicUrlApps: exposeRequested(args.values),
				onLateStart: (start) => {
					if (leftOut.length === 0) return;

					const { output } = view;
					const preflightedApps = new Set(Object.keys(appsForDev));
					const activeRunServices = new Set(plan.requiredServiceKeys);
					let servicesPreparedForPendingStart = false;
					bindLateStarts(output, {
						apps: env.apps,
						services: env.services,
						runServices: activeRunServices,
						running: () => [
							...startedApps(),
							...Object.keys(classifiedApps.reusedApps),
						],
						prepareServices: async (missingServices) => {
							const text = `Starting services for late apps: ${missingServices.join(", ")}`;
							output.announce("buncargo", text, { raw: formatStep(text) });
							await pipeline.prepare({
								onlyServices: [...activeRunServices, ...missingServices],
								prepare: "migrate",
								startServers: false,
								seed: "skip",
								verbose: false,
								checkLinks: false,
								claim: prepareOptions.claim,
								signal,
							});
							for (const service of missingServices) {
								activeRunServices.add(service);
							}
							servicesPreparedForPendingStart = true;
						},
						servedElsewhere: async (apps) => {
							const classified = await classify(apps);
							const [sick] = classified.unhealthy;
							if (sick) throw new CliError(unhealthyAppMessage(sick));
							return {
								reused: Object.keys(classified.reusedApps),
								portOwners: classified.portOwners,
							};
						},
						preflight: async (names) => {
							const ran = await runLatePreflight(env, config.preflight, names, [
								...preflightedApps,
							]);
							for (const name of names) preflightedApps.add(name);
							return ran;
						},
						start: async (more, lateOptions) => {
							const startedServices = servicesPreparedForPendingStart;
							servicesPreparedForPendingStart = false;
							for (const name of Object.keys(more)) {
								const warning = await reclaimAppRoute(env, name);
								if (warning) output.event(name, warning, "warn");
							}
							return start(more, {
								...lateOptions,
								serviceNames: [...activeRunServices],
								runBeforeServers: startedServices,
							});
						},
						// Never a prompt over the TUI; `--takeover` still takes one over.
						leasePolicy: cliLeasePolicy({
							takeover: () => takeover,
							interactive: false,
						}),
						signal,
					});
				},
			});
			return undefined;
		},
		{ onCleanupError: warnCleanupFailed },
	);
}

function warnCleanupFailed(error: unknown): void {
	log.warn(`Cleanup failed: ${getErrorMessage(error)}`);
}

/**
 * `--seed` with `seed.afterApps`: start the apps it needs that are not up
 * yet, seed, and stop them again.
 */
async function seedWithItsApps(
	env: AnyDevEnvironment,
	run: DevRunState,
	prepared: Prepared,
	appNames: readonly string[],
	options: {
		classify: (apps: Record<string, ResolvedApp>) => Promise<ClassifiedCliApps>;
		timer: PhaseTimer;
		signal: AbortSignal;
	},
): Promise<void> {
	const { classify, timer, signal } = options;
	const { apps } = planStart(env.apps, env.services, {
		onlyApps: [...appNames],
	});
	const classified = await timer.measure("app ports", () => classify(apps));
	const [firstUnhealthy] = classified.unhealthy;
	if (firstUnhealthy) {
		throw new CliError(unhealthyAppMessage(firstUnhealthy), [
			"Stop the existing process or free the port.",
		]);
	}

	const startApps = startableApps(classified.startApps, false);
	if (Object.keys(startApps).length === 0) {
		const seed = () => env.runSeed({ force: true, signal });
		assertSeedSucceeded(await timer.measure("seed", seed));
		return;
	}

	await withScope(
		async (scope) => {
			const pids = await internalsOf(env).seedWithPrerequisites(prepared, {
				apps: startApps,
				reused: classified.reusedApps,
				leasePolicy: cliLeasePolicy({ takeover: () => initialTakeover(false) }),
				signal,
				open: async (claimed) => {
					const [firstSkip] = claimed.skipped;
					if (firstSkip) {
						throw new CliError(
							`--seed cannot start ${firstSkip.app}: ${firstSkip.key} is in use by another run.`,
							leaseHints(firstSkip),
						);
					}
					const view = await openDevOutput(env, claimed.apps, { tui: "off" });
					scope.defer(() => view.stop());
					run.failureContext.output = view.output;
					signal.throwIfAborted();
					view.start();
					return view.output;
				},
				reactiveTasks: false,
				onAppPhase: (name, life, previous) => {
					trackRunning(run.runningApps, name, life, previous);
				},
			});
			const spawned = Object.fromEntries(
				Object.entries(pids).filter(
					(entry): entry is [string, number] => entry[1] !== undefined,
				),
			);
			scope.defer(() => {
				for (const name of Object.keys(spawned)) run.runningApps.delete(name);
			});
			scope.defer(() => stopDevServers(spawned));
		},
		{ onCleanupError: warnCleanupFailed },
	);
	signal.throwIfAborted();
}

/**
 * The apps `--apps` or `--profile` select, `undefined` for every app. argv
 * only ever yields plain strings: every `--apps` name is checked against the
 * config's app keys here, before planning trusts them.
 */
function selectDevApps(
	env: Pick<AnyDevEnvironment, "apps" | "profiles">,
	args: DevArgs,
): string[] | undefined {
	const names = requestedApps(args);
	if (names === undefined) return selectProfileApps(env, args.values.profile);
	assertConfiguredApps(Object.keys(env.apps), names);
	return names;
}

/**
 * The apps `--profile` selects, or the `default` profile's when neither it nor
 * `--apps` is given. `undefined` means every app.
 */
export function selectProfileApps(
	env: Pick<AnyDevEnvironment, "profiles">,
	name: string | undefined,
): string[] | undefined {
	const profiles = env.profiles ?? {};
	if (name !== undefined && !profiles[name]) {
		const { message, hint } = describeUnknownProfile(name, profiles);
		throw new CliError(message, [hint]);
	}

	// Validation checked these against the applied config, which includes the
	// apps integrations add, so every name is an app key at runtime.
	const limit = profileAppLimit(selectActiveProfile(profiles, name));
	return limit && [...limit];
}

/**
 * `--seed` forces the seed in preparation, so an explicit seed request
 * ignores `seed.check` and "not needed" can only mean the selection left out
 * its services. Exits 1 on failure, like every other flow.
 */
function reportCliSeed(
	env: Pick<AnyDevEnvironment, "services" | "apps">,
	seedConfig: EnvironmentInternals["config"]["seed"],
	seed: PreparedSeed,
	selectedServices: readonly string[],
	selectedApps: Readonly<Record<string, ResolvedApp>>,
): number {
	const outcome: SeedOutcome =
		seed.kind === "ran" ? seed.outcome : { status: "not-needed" };

	return typedSwitch(outcome, "status", {
		"not-configured": () => {
			throw new CliError("No seed command is configured.", [
				"Add a seed block to your dev config:",
				"  seed: { command: 'bun run run:seeder' }",
			]);
		},
		"not-needed": () => {
			throw (
				seedSelectionError(seedConfig, selectedServices, env, selectedApps) ??
				new CliError("The seed did not run for this selection.")
			);
		},
		// The run's failure block shows the seed's last lines.
		failed: (failed) => {
			throw new SeedFailedError(failed);
		},
		succeeded: seedingComplete,
	});
}

function seedingComplete(): number {
	log.line();
	log.success("Seeding complete");
	return 0;
}
