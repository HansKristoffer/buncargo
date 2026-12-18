import { resolve } from "node:path";
import { anySignal, mapValues, pick, toError, typedSwitch } from "hanzio";
import type { ContainerRuntimeAdapter } from "../../container-runtime/types";
import type { NextEnvGuard } from "../../next/next-env-guard";
import type { NextRouteHints } from "../../next/warm";
import { startableApps } from "../../planning";
import type {
	AppReadyTools,
	PortAllocationMode,
	ResolvedApp,
} from "../../types";
import {
	formatCheckSlotWait,
	processCheckSlot,
	withCheckSlot,
} from "../check-slots";
import { abortableSleep, abortError } from "../deadline";
import { readEnvOverrides, warnShadowedSecrets } from "../env-overrides";
import { isCancellation } from "../errors";
import { waitForDevServers } from "../network";
import { allocatedExtraPorts } from "../port-allocation";
import { ResourceScope, scopeFailure } from "../scope";
import {
	formatMissingRequiredSecrets,
	loadAppSecrets,
	missingRequiredSecrets,
} from "../secrets/index";
import {
	formatPidLine,
	formatStep,
	formatWait,
	formatWarn,
	prefixWidth,
	SLOW_STEP_MS,
} from "../style";
import {
	type AppEvent,
	AppFailure,
	type AppLife,
	AppStopped,
	appState,
	RunInterrupted,
} from "./app-lifecycle";
import { runPrebuild, spawnManagedApp } from "./app-process";
import { AppSupervision, type SupervisedApp } from "./app-supervision";
import { watchApp } from "./app-watch";
import { createCaptureRestarts } from "./capture-restarts";
import { createMilestoneScanner, type ReachedMilestone } from "./milestones";
import {
	type CapturedValue,
	createOutputCaptureScanner,
} from "./output-capture";
import {
	type DriftProbe,
	systemDriftProbe,
	watchPortDrift,
} from "./port-drift";
import {
	classifyPortOccupant,
	createPortOwnerSnapshotAsync,
	currentPortOwner,
	formatPortOwner,
	getPortOwnerAsync,
	killPortOwner,
	type PortOwner,
	type PortOwnerSnapshot,
} from "./port-owner";
import type { AppChild } from "./pty-app";
import {
	createReactiveTasks,
	type ReactiveTaskRunner,
	type ReactiveTasksInput,
} from "./reactive-tasks";
import { printStream, RunOutput } from "./run-output";
import {
	mergePhaseLayers,
	planPhaseDag,
	planSpawnOrder,
	transitiveDependents,
} from "./start-order";
import { watchForStopAgain } from "./stop-again";
import {
	loopbackFor,
	normalizeWarmEntries,
	warmPathOf,
	warmUp,
} from "./warm-up";
import { spawnOwnedWorker } from "./worker-ownership";

export { stopDevServers } from "./app-supervision";

/** Work triggered once named apps are ready (such as post-app seeding). */
export interface AfterAppsTask {
	/** Short label for failure reasons (`"seed"`). */
	label: string;
	/** Apps that must be ready before `run` starts. */
	apps: readonly string[];
	/**
	 * When true, remaining apps wait for `run` to finish before spawning.
	 * When false, `run` starts as soon as `apps` are ready and overlaps the
	 * remaining apps, settling before `onReady`.
	 */
	beforeOtherApps: boolean;
	run: (signal: AbortSignal) => Promise<void>;
}

export interface StartDevServersOptions {
	onPhase?: (name: string, ms: number) => void;
	/** Reports a supervised failure after a library start returned its pids. */
	onFailure?: (error: unknown) => void;
	/** The config's `unsetEnv`, kept from every app and prebuild. */
	unsetEnv?: readonly string[];
	skipContainers?: boolean;
	signal?: AbortSignal;
	shutdownGraceMs?: number;
	runtime?: ContainerRuntimeAdapter;
	/** All selected app waves have completed readiness. */
	onReady?: (signal?: AbortSignal) => void | Promise<void>;
	/** Runs right before one app spawns (first start, late start, or respawn). */
	beforeApp?: (
		name: string,
		signal?: AbortSignal,
		options?: { readonly respawn?: boolean },
	) => void | Promise<void>;
	/** Runs after one app passes readiness (and on restarts), before downstream waves proceed. */
	onAppReady?: (
		name: string,
		signal: AbortSignal | undefined,
		watch: boolean,
		tools: AppReadyTools,
	) => void | Promise<void>;
	verbose?: boolean;
	productionBuild?: boolean;
	/** Compose/project name used to classify port occupants. */
	projectName?: string;
	/** Active port allocation mode, used to resolve app `extraPorts`. */
	portMode?: PortAllocationMode;
	/** App that owns the TTY. Others get prefixed pipes. Ignored by the TUI. */
	attach?: string;
	/**
	 * Where app output goes. Default: prefixed lines on stdout. The TUI passes
	 * one whose `terminals` are `pty`, which gives every app its own terminal.
	 * One passed in is the caller's to close.
	 */
	output?: RunOutput;
	/** Extra args appended to the attached app command. */
	extraArgs?: string[];
	/** Called after wave-1 apps are healthy (CLI opens tunnels here). */
	onAfterWave1?: (signal?: AbortSignal) => Promise<void>;
	/**
	 * Hold `needsPublicUrls` apps back for wave 2. Default: true.
	 *
	 * Wave 2 spawns after `onAfterWave1` has published tunnel URLs; with no
	 * tunnel opening, deferring only delays those apps' health checks. Pass the
	 * expose flag here so one static config works with and without it.
	 */
	deferPublicUrlApps?: boolean;
	/** Supervise children until they exit. Default: false */
	waitForExit?: boolean;
	/** Called once when the run is interrupted: SIGINT/SIGTERM/SIGHUP, or the attached app quit (waitForExit only). */
	onSignal?: () => void | Promise<void>;
	/**
	 * Override the health check, which is asked for one app at a time: the
	 * app is ready when it resolves. Quiet: the run reports readiness itself.
	 */
	waitForHealth?: (
		apps: Record<string, ResolvedApp>,
		signal?: AbortSignal,
	) => Promise<void>;
	/**
	 * Every step of an app's life (`app-lifecycle.ts`): spawned (a new
	 * `pid`), reused, ready, restarting, down with its verdict. The rows, the
	 * logs and the run registry read the same value, so they agree.
	 *
	 * Its return value is awaited only for `restarting`, before the new
	 * process spawns; nothing else about starting servers may wait on it.
	 */
	onAppPhase?: (
		name: string,
		life: AppLife,
		previous: AppLife,
	) => void | Promise<void>;
	/**
	 * An app's process printed a line one of its `milestones` matched, or an
	 * integration reported a step of it (`step` in `onAppReady`), with that
	 * process's pid: a step worth reporting.
	 */
	onMilestone?: (
		name: string,
		pid: number,
		milestone: ReachedMilestone,
	) => void;
	/**
	 * An app printed a value one of its `captures` matched. Returns the keys
	 * that changed (`captured.<name>`, `publicUrls.<app>`); apps whose
	 * `restartOn` names one are restarted with fresh env.
	 */
	onCapture?: (
		app: string,
		captured: CapturedValue,
	) => readonly string[] | Promise<readonly string[]>;
	/**
	 * An app that does not become ready is stopped and the others keep
	 * running, unless a later app `startAfter`s it. Default: false, the run
	 * ends - what `ci` and a library `start()` want. `buncargo dev` turns it on.
	 */
	keepOthersOnFailure?: boolean;
	/** Start the apps' `watch` watchers. Default: true; `dev --no-watch` passes false. */
	watch?: boolean;
	/**
	 * How to notice an app listening on another port than its own while it
	 * starts (see `port-drift.ts`). `false` turns it off. Default: the system.
	 */
	portDrift?: DriftProbe | false;
	/**
	 * A port-owner snapshot taken immediately before spawning wave 1 (by
	 * `classifyCliApps`, when nothing was stopped or prompted since). Consumed
	 * once by the first layer; later layers and wave 2 read fresh.
	 */
	initialPortOwners?: PortOwnerSnapshot;
	/** Work run once named prerequisite apps are ready (e.g. `seed.afterApps`). */
	afterAppsTask?: AfterAppsTask;
	/**
	 * Startup seed running beside apps (`seed.beforeApps: false`). Apps with
	 * `warm` wait for this promise to resolve before warming unless
	 * `warmTiming: "immediate"` is set.
	 */
	seedSettled?: Promise<void>;
	/**
	 * Containers and migrations starting in parallel with service-free apps.
	 * Apps declaring `requiredServices` wait for this promise before spawning,
	 * and `onReady` waits for it even when all spawned apps are service-free.
	 */
	servicesReady?: Promise<void>;
	/**
	 * Told each app's spawn env (secrets beneath the computed env) as it is
	 * built, on the first spawn and every restart: the egress guard learns
	 * `allowHostsOf` hosts here.
	 */
	onAppEnv?: (name: string, env: Readonly<Record<string, string>>) => void;
	/** Reactive finite tasks (`onAppReady` / `watch`) supervised beside the apps. Pass `false` to disable. */
	reactiveTasks?: ReactiveTasksInput | false;
	/**
	 * Called after startup waves settle and before `onReady`, giving callers
	 * the session's controls: restart/announce hooks for external watchers
	 * (such as cross-repo links), and starting apps the run left out.
	 */
	onReadyWatch?: (controls: SessionControls, signal: AbortSignal) => void;
}

/** What a caller may ask of a session once its startup waves have settled. */
export interface SessionControls {
	restart(name: string, reason?: string): Promise<boolean>;
	announce(target: string, text: string): void;
	ownedApps(): readonly string[];
	/**
	 * Start apps this run left out at startup, as `essential: false` ones: the
	 * run went on without them, so their going down never ends it. Each layer
	 * of `startAfter` is ready before the next spawns. Resolves with the apps
	 * it took on once they are supervised, before they spawn; throws, taking
	 * on none, when their secrets cannot be loaded or the run is ending.
	 */
	start(
		apps: Record<string, ResolvedApp>,
		options?: { initialPortOwners?: PortOwnerSnapshot },
	): Promise<readonly string[]>;
}

function resolveAppEnv(
	envVarsByApp:
		| Record<string, Record<string, string>>
		| ((name: string) => Record<string, string>),
	name: string,
): Record<string, string> {
	return typeof envVarsByApp === "function"
		? envVarsByApp(name)
		: (envVarsByApp[name] ?? {});
}

/**
 * How long a start reads a port again before refusing it for a holder that is
 * not this checkout's: the one the wave's snapshot named may be exiting.
 */
const HOLDER_RECHECK_MS = 1000;

/** What preparing any app's ports reads of the run. */
interface PortScope {
	root: string;
	projectName: string;
	verbose: boolean;
	runtime: ContainerRuntimeAdapter | undefined;
	skipContainers: boolean | undefined;
}

/** One app's ports, and how long its holder gets to stop. */
interface AppPorts {
	name: string;
	port: number | undefined;
	extraPorts: readonly number[];
	graceMs: number | undefined;
}

function classify(
	scope: Pick<PortScope, "root" | "projectName" | "runtime">,
	owner: PortOwner | null,
) {
	return classifyPortOccupant(owner, {
		root: scope.root,
		projectName: scope.projectName,
		runtime: scope.runtime?.name,
	});
}

async function prepareAppPort(
	scope: PortScope,
	app: AppPorts,
	owners: PortOwnerSnapshot,
): Promise<"reuse" | "start"> {
	if (app.port === undefined) return "start";

	const decision = await preparePort(scope, app, app.port, owners);
	if (decision === "reuse") return "reuse";

	await clearExtraPorts(scope, app, owners);
	return "start";
}

/**
 * What the app listens on besides its port: a process of this checkout
 * still holding one (an emulator its last CLI left running) goes like a
 * leftover on the port itself, and anything else stops the start with its
 * name rather than the app's own "port taken". Reuses `preloadedOwners` when
 * every extra port is already proven free (or has complete ownership info);
 * falls back to a fresh targeted snapshot on respawns or busy processes whose
 * working directory was not resolved yet.
 */
async function clearExtraPorts(
	scope: PortScope,
	app: AppPorts,
	preloadedOwners?: PortOwnerSnapshot,
): Promise<void> {
	if (app.extraPorts.length === 0) return;
	const busyExtras = preloadedOwners
		? app.extraPorts.filter((extra) => preloadedOwners.isBusy(extra))
		: [...app.extraPorts];
	if (busyExtras.length === 0) return;
	const canReusePreloaded =
		preloadedOwners !== undefined &&
		busyExtras.every((extra) => {
			const holder = preloadedOwners.owner(extra);
			return holder?.kind !== "process" || holder.cwd !== undefined;
		});
	const owners = canReusePreloaded
		? preloadedOwners
		: await createPortOwnerSnapshotAsync({
				runtime: scope.runtime,
				skipContainers: scope.skipContainers,
				ports: busyExtras,
			});
	for (const extra of busyExtras) {
		await preparePort(scope, app, extra, owners);
	}
}

/**
 * Stop what a process of this checkout holds on `ports`, and nothing else: an
 * app's process exited on its own and its servers stayed. Unlike a start,
 * a port held by something else is left alone and not refused, since nothing
 * is starting on it. Resolves with the ports it freed.
 */
export async function clearLeftovers(
	ports: readonly number[],
	options: {
		graceMs: number;
		root: string;
		projectName: string;
		runtime: ContainerRuntimeAdapter | undefined;
	},
): Promise<number[]> {
	if (ports.length === 0) return [];
	const { runtime } = options;
	// Only a process of this checkout is cleared: never ask the runtime.
	const owners = await createPortOwnerSnapshotAsync({
		runtime,
		skipContainers: true,
		ports: [...ports],
	});
	const freed: number[] = [];
	// One after another: a process on several of them is gone after the first.
	for (const port of ports) {
		const owner = owners.owner(port);
		if (classify(options, owner) !== "kill" || owner?.kind !== "process")
			continue;
		// Only the holder read above: a port that changed hands since (a new
		// start of this checkout) is that start's.
		const released = await killPortOwner(port, {
			runtime,
			skipContainers: true,
			timeout: options.graceMs,
			onlyPids: owner.pids,
		});
		if (released) freed.push(port);
	}
	return freed;
}

async function preparePort(
	scope: PortScope,
	app: AppPorts,
	port: number,
	owners: PortOwnerSnapshot,
): Promise<"reuse" | "start"> {
	const { name, graceMs } = app;
	const { runtime, skipContainers } = scope;
	const owner = owners.owner(port);
	const describe = (holder: PortOwner) =>
		formatPortOwner(port, holder, { runtime: runtime?.name });

	return typedSwitch(classify(scope, owner), {
		reuse: () => "reuse",
		fail: async (): Promise<"reuse" | "start"> => {
			if (!owner) return "start";
			// A container is not one exiting: asking the runtime again every
			// 100 ms for a second would only delay the refusal.
			if (owner.kind === "container") {
				throw new AppFailure(name, "start", describe(owner));
			}
			const current = await currentPortOwner(
				() => getPortOwnerAsync(port, { runtime, skipContainers }),
				{ timeoutMs: HOLDER_RECHECK_MS },
			);
			if (current && classify(scope, current) === "fail") {
				throw new AppFailure(name, "start", describe(current));
			}
			// Gone, or since taken by something this run may reuse or stop.
			const fresh = { owner: () => current, isBusy: () => current !== null };
			return preparePort(scope, app, port, fresh);
		},
		kill: async (): Promise<"start"> => {
			const released = await killPortOwner(port, {
				verbose: scope.verbose,
				runtime,
				skipContainers,
				timeout: graceMs,
			});
			// `false` is also "it was gone before it could be stopped".
			const holder = released
				? null
				: await getPortOwnerAsync(port, { runtime, skipContainers });
			if (holder) {
				const held = describe(holder);
				const stopIt =
					holder.kind === "process"
						? `Stop it with \`kill ${holder.pids.join(" ")}\``
						: "Stop it";
				const refusal = `${name} cannot start: ${held}, which did not stop when buncargo stopped the leftover process on it. ${stopIt}, then start again.`;
				throw new AppFailure(name, "start", refusal);
			}
			return "start";
		},
		free: () => "start",
	});
}

/**
 * The apps' Infisical secrets, refusing with one error naming every missing
 * required key per app rather than each app crashing on its own first read of
 * one. Lowest precedence: the app's computed env (`appEnv`) is layered on top,
 * and `loadAppSecrets` drops keys the developer already exported.
 * Fetches are cached per scope, so a second call costs nothing, and no app
 * declaring a scope spawns nothing.
 */
export async function loadStartSecrets(
	apps: Record<string, ResolvedApp>,
	appEnv: (name: string) => Record<string, string>,
	options: { signal?: AbortSignal; onWait?: (ms: number) => void } = {},
): Promise<Record<string, Record<string, string>>> {
	const secrets = await loadAppSecrets(apps, options);

	const missing = missingRequiredSecrets(apps, (name) => ({
		...process.env,
		...secrets[name],
		...appEnv(name),
	}));

	if (Object.keys(missing).length > 0) {
		throw new Error(formatMissingRequiredSecrets(missing));
	}

	return secrets;
}

/** How an app shows it is ready: alive is no check at all. */
function readinessCheck(config: ResolvedApp): "output" | "health" | "none" {
	return typedSwitch(config.readiness.kind, {
		output: () => "output" as const,
		http: () => "health" as const,
		alive: () => "none" as const,
		none: () => "none" as const,
	});
}

/** The run's own interruption: a Ctrl-C (or SIGTERM, SIGHUP) to this process. */
function interruptOnSignals(): { signal: AbortSignal; dispose(): void } {
	const controller = new AbortController();
	const interrupt = () =>
		controller.abort(new RunInterrupted("Run interrupted"));
	const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

	for (const signal of signals) process.on(signal, interrupt);

	return {
		signal: controller.signal,
		dispose: () => {
			for (const signal of signals) process.off(signal, interrupt);
		},
	};
}

function toAppFailure(name: string, error: unknown): AppFailure {
	if (error instanceof AppFailure) return error;

	const message = error instanceof Error ? error.message : String(error);
	return new AppFailure(name, "not-ready", message, { cause: error });
}

/**
 * Overlap task triggered as soon as every prerequisite app in `waitingOn`
 * reports ready, while remaining apps keep starting in parallel.
 */
function createDeferredTask(
	waitingOn: readonly string[],
	run: (signal: AbortSignal) => Promise<void>,
	supervisor: AppSupervision,
) {
	const pending = new Set(waitingOn);
	const controller = new AbortController();
	const taskSignal = anySignal(supervisor.signal, controller.signal);
	let settled = false;
	let started = false;
	const completion = Promise.withResolvers<void>();
	void completion.promise.catch(() => {});

	const start = () => {
		if (started) return;
		started = true;
		Promise.resolve()
			.then(() => run(taskSignal))
			.then(
				() => completion.resolve(),
				(error) => {
					supervisor.controller.abort(error);
					completion.reject(error);
				},
			)
			.finally(() => {
				settled = true;
			});
	};

	return {
		done: completion.promise,
		startIfReady() {
			if (pending.size === 0) start();
		},
		onAppReady(name: string) {
			if (pending.delete(name) && pending.size === 0) start();
		},
		async wait() {
			if (!started && pending.size > 0) {
				throw new Error(
					`Prerequisite app(s) did not become ready: ${[...pending].join(", ")}`,
				);
			}
			if (!started) start();
			await supervisor.race(completion.promise);
		},
		cancel(error?: unknown) {
			if (!settled) controller.abort(error);
		},
		async settled() {
			if (started) await Promise.allSettled([completion.promise]);
		},
	};
}

/**
 * Start configured dev servers, holding `needsPublicUrls` apps for a second
 * wave when tunnels are opening (see `deferPublicUrlApps`).
 */
export async function startDevServers(
	apps: Record<string, ResolvedApp>,
	root: string,
	envVarsByApp:
		| Record<string, Record<string, string>>
		| ((name: string) => Record<string, string>),
	ports: Record<string, number>,
	options: StartDevServersOptions = {},
): Promise<Record<string, number>> {
	const {
		verbose = true,
		productionBuild = false,
		projectName = "",
		attach: attachOverride,
		extraArgs = [],
		onAfterWave1,
		waitForExit = false,
		onSignal,
		waitForHealth,
		deferPublicUrlApps = true,
		onCapture,
		afterAppsTask,
	} = options;

	const startable = startableApps(apps, productionBuild);

	// Here rather than in the environment layer: every spawner (the
	// environment's `spawn()`, used by `start()` and the CLI) goes through this
	// function, so no caller can miss it.
	const secrets = await loadStartSecrets(
		startable,
		(name) => resolveAppEnv(envVarsByApp, name),
		{
			signal: options.signal,
			onWait: (ms) => options.onPhase?.("secrets", ms),
		},
	);

	warnShadowedSecrets(
		root,
		readEnvOverrides(root),
		Object.values(secrets).flatMap((values) => Object.keys(values)),
	);

	const appEnv = (name: string) => {
		const env = { ...secrets[name], ...resolveAppEnv(envVarsByApp, name) };
		options.onAppEnv?.(name, env);
		return env;
	};

	const order = planSpawnOrder(
		startable,
		deferPublicUrlApps,
		afterAppsTask?.beforeOtherApps ? afterAppsTask.apps : undefined,
	);
	const reactiveTasksInput = options.reactiveTasks || undefined;
	const nameWidth = prefixWidth([
		...Object.keys(startable),
		...Object.keys(reactiveTasksInput?.tasks ?? {}),
	]);
	const output = options.output ?? new RunOutput({ terminals: "pipe" });
	const stopPrinting = options.output
		? undefined
		: printStream(output, { width: nameWidth });
	const closeOwnOutput = async () => {
		if (options.output) return;
		await output.close();
		output.dispose();
		stopPrinting?.();
	};

	// Under pseudo-terminals every app has a terminal of its own: none needs the real one.
	const configuredInteractive =
		output.terminals === "pty"
			? undefined
			: Object.entries(startable).find(([, app]) => app.interactive)?.[0];
	const attachedName = attachOverride ?? configuredInteractive;

	if (attachOverride && !startable[attachOverride]) {
		throw new Error(`--attach=${attachOverride} is not in the start set`);
	}

	const interrupts = interruptOnSignals();
	let overlapTask: ReturnType<typeof createDeferredTask> | undefined;
	let reactiveTasks: ReactiveTaskRunner | undefined;

	const supervised = (config: ResolvedApp, name: string): SupervisedApp => ({
		optional: !config.essential,
		worker: config.port === undefined,
		checked: readinessCheck(config) !== "none",
		attached: name === attachedName,
		port: config.port === undefined ? undefined : ports[name],
		extraPorts: allocatedExtraPorts(
			{ [name]: config },
			ports,
			options.portMode,
		),
		graceMs: config.stopGraceMs,
		stopDescendants: config.stopDescendants,
		startAfter: config.startAfter,
	});

	const supervisor = new AppSupervision(mapValues(startable, supervised), {
		signal: anySignal(options.signal, interrupts.signal),
		shutdownGraceMs: options.shutdownGraceMs,
		keepOthersOnFailure: options.keepOthersOnFailure,
		requiredBy: afterAppsTask
			? [{ label: afterAppsTask.label, apps: afterAppsTask.apps }]
			: undefined,
		clearLeftovers: (_name, appPorts) =>
			clearLeftovers(appPorts, {
				// Nothing left to save: the process that saved data is gone.
				graceMs: 2000,
				root,
				projectName,
				runtime: options.runtime,
			}),
		onPhase: (name, life, previous, event) => {
			if (life.phase === "ready" && previous.phase !== "ready") {
				overlapTask?.onAppReady(name);
				warm(name, life);
			}
			reactiveTasks?.onAppPhase(name, life.phase, previous.phase);
			showPhase(name, life, previous, event);
			return options.onAppPhase?.(name, life, previous);
		},
		onNotice: (name, text) =>
			output.announce(name, text, { raw: formatWarn(text), level: "warn" }),
	});

	reactiveTasks = createReactiveTasks(reactiveTasksInput, {
		root,
		apps,
		output,
		signal: supervisor.signal,
		watch: options.watch,
		unsetEnv: options.unsetEnv,
		shutdownGraceMs: options.shutdownGraceMs,
	});

	if (afterAppsTask && !afterAppsTask.beforeOtherApps) {
		overlapTask = createDeferredTask(
			afterAppsTask.apps.filter((name) => name in startable),
			afterAppsTask.run,
			supervisor,
		);
	}

	const barrierSeed = afterAppsTask?.beforeOtherApps
		? Promise.withResolvers<void>()
		: undefined;
	void barrierSeed?.promise.catch(() => {});

	const seedPromise: Promise<void> | undefined =
		overlapTask?.done ?? barrierSeed?.promise ?? options.seedSettled;
	let startupSeedDone = seedPromise === undefined;
	if (seedPromise) {
		void seedPromise.then(
			() => {
				startupSeedDone = true;
			},
			() => {
				startupSeedDone = true;
			},
		);
	}

	let servicesAreReady = options.servicesReady === undefined;
	const serviceReadyListeners: (() => void)[] = [];
	if (options.servicesReady) {
		void options.servicesReady.then(
			() => {
				servicesAreReady = true;
				for (const notify of serviceReadyListeners.splice(0)) notify();
			},
			(error) => {
				supervisor.controller.abort(error);
			},
		);
	}

	const pids = supervisor.pids;

	/** The rows: stream mode, the TUI and the log files, through `output`. */
	function showPhase(
		name: string,
		life: AppLife,
		previous: AppLife,
		event: AppEvent,
	): void {
		if (verbose && life.pid !== undefined && life.pid !== previous.pid) {
			output.announce(name, `PID: ${life.pid}`, {
				raw: formatPidLine(name, life.pid, nameWidth),
			});
		}

		if (event.type === "restarting") {
			const text = `restarting: ${event.reason}`;
			output.announce(name, text, {
				raw: formatStep(`🔁 Restarting ${name}: ${event.reason}`),
			});
		}

		// The run is ending: its rows stay as they were.
		if (event.type === "exited" && event.runEnding) return;

		const show = () => {
			// Read when shown: parking may have decided more since, and a
			// newer process's row is not this one's to change.
			const now = supervisor.life(name);
			if (now.generation !== life.generation) return;

			const state = appState(now);
			const shown = output.states.get(name);
			const same =
				shown?.state === state.state &&
				shown.detail === state.detail &&
				shown.restartable === state.restartable;
			if (!same) output.state(name, state);
		};

		// After the app's last screen, so its final words precede the verdict.
		const screen = output.screens.get(name);
		if ((event.type === "exited" || event.type === "stopped") && screen)
			void screen.flush().then(show);
		else show();
	}

	const portScope: PortScope = {
		root,
		projectName,
		verbose,
		runtime: options.runtime,
		skipContainers: options.skipContainers,
	};
	/** `name`'s ports as this run holds them. */
	const portsOf = (name: string, config: ResolvedApp): AppPorts => ({
		name,
		port: ports[name],
		extraPorts: allocatedExtraPorts(
			{ [name]: config },
			ports,
			options.portMode,
		),
		graceMs: config.stopGraceMs,
	});

	const firstSpawns = new Map<string, Promise<boolean>>();
	// A replaced app is ready again the way it was the first time: checked
	// on the side, so a failing restart never stalls the others.
	const restartApp = async (name: string, reason?: string) => {
		// Never spawned (a later layer whose prerequisite did not come up, or
		// its port was held): a restart is its first spawn, one at a time.
		const spawning = firstSpawns.get(name);
		if (spawning) return spawning;

		const life = supervisor.has(name) ? supervisor.life(name) : undefined;
		const config = startable[name];
		if (life?.generation === 0 && life.phase === "down" && config) {
			const first = spawnLate({ [name]: config })
				.then(() => supervisor.life(name).generation > 0)
				.finally(() => firstSpawns.delete(name));
			firstSpawns.set(name, first);
			return first;
		}

		const replaced = await supervisor.restart(name, reason);
		if (replaced) checkOnTheSide(name, true);

		return replaced;
	};

	// Automatic restarts (`watch`, `restartOn`, reactive links) leave an app
	// alone when the user explicitly stopped it with `s`; manual `r`/`s`/CLI
	// restarts still bring it back up.
	const autoRestartApp = (name: string, reason?: string): Promise<boolean> => {
		const life = supervisor.life(name);
		const intentionallyStopped =
			life.phase === "down" &&
			life.end?.verdict === "stopped" &&
			life.end.exit === undefined;
		if (intentionallyStopped) return Promise.resolve(false);
		return restartApp(name, reason);
	};

	output.controls = {
		restart: (name) => {
			if (reactiveTasks?.has(name)) {
				return Promise.resolve(reactiveTasks.trigger(name, "requested"));
			}
			return restartApp(name, "requested");
		},
		stop: (name) => {
			if (reactiveTasks?.has(name)) {
				return reactiveTasks.cancel(name);
			}
			return supervisor.stopApp(name);
		},
	};

	const scannerFor = createCaptureRestarts(startable, {
		signal: supervisor.signal,
		onCapture: (app, captured) => {
			output.capture(app, captured);
			return onCapture?.(app, captured) ?? [];
		},
		restart: async (name) => {
			await autoRestartApp(name);
		},
	});

	/** Spared if it goes down now: `essential: false`, on probation, or parked. */
	const spared = (name: string) =>
		supervisor.life(name).standing !== "essential";
	let pendingWave1Owners = options.initialPortOwners;
	const nextEnvGuards = new Map<string, NextEnvGuard | null>();
	const nextCachePublishers = new Map<
		string,
		(route: string, requestedAt?: number) => boolean
	>();
	const nextRouteHintsMap = new Map<string, NextRouteHints>();
	let closeEnvGuardFn: ((guard: NextEnvGuard | null) => void) | undefined;
	let compileNextRoutesFn:
		| ((
				routes: readonly string[],
				origin: string,
				signal?: AbortSignal,
		  ) => Promise<void>)
		| undefined;
	const closeNextEnvGuards = () => {
		if (closeEnvGuardFn) {
			for (const guard of nextEnvGuards.values()) closeEnvGuardFn(guard);
		}
		nextEnvGuards.clear();
	};
	supervisor.signal.addEventListener("abort", closeNextEnvGuards, {
		once: true,
	});

	async function prepareBatchPorts(
		wave: Record<string, ResolvedApp>,
		probation: (name: string) => boolean,
		preloadedOwners?: PortOwnerSnapshot,
	): Promise<{ toStart: [string, ResolvedApp][]; reused: string[] }> {
		// Per wave, not per run: a later wave spawns after tunnels have opened
		// and earlier servers have bound their ports.
		supervisor.signal.throwIfAborted();

		const suppliedOwners = preloadedOwners ?? pendingWave1Owners;
		if (!preloadedOwners) pendingWave1Owners = undefined;
		const wavePorts = [
			...Object.keys(wave).flatMap((name) => {
				const port = ports[name];
				return port === undefined ? [] : [port];
			}),
			...allocatedExtraPorts(wave, ports, options.portMode),
		];
		const portOwners =
			suppliedOwners ??
			(await createPortOwnerSnapshotAsync({
				signal: supervisor.signal,
				runtime: options.runtime,
				skipContainers: options.skipContainers,
				ports: wavePorts,
			}));

		const toStart: [string, ResolvedApp][] = [];
		const reused: string[] = [];
		for (const [name, config] of Object.entries(wave)) {
			const prepared = await prepareAppPort(
				portScope,
				portsOf(name, config),
				portOwners,
			);
			supervisor.signal.throwIfAborted();

			if (prepared === "start") {
				toStart.push([name, config]);
				continue;
			}

			if (verbose) {
				const text = `♻️  Reusing existing process on port ${ports[name]} (${name})`;
				output.announce(name, text, { raw: formatStep(text) });
			}

			supervisor.reuse(name, probation(name));
			reused.push(name);
		}
		return { toStart, reused };
	}

	/** Prepare (integration `beforeApp` + `prebuild`), spawn and register one app. */
	async function spawnPreparedApp(
		name: string,
		config: ResolvedApp,
		onProbation: boolean,
	): Promise<void> {
		supervisor.signal.throwIfAborted();
		if (options.beforeApp) {
			await options.beforeApp(name, supervisor.signal);
			supervisor.signal.throwIfAborted();
		}
		if (config.prebuild) {
			await runPrebuild(name, config, root, appEnv(name), {
				signal: supervisor.signal,
				output,
				graceMs: options.shutdownGraceMs,
				unsetEnv: options.unsetEnv,
			});
			supervisor.signal.throwIfAborted();
		}

		const attached = name === attachedName;
		const onText = scannerFor(name, config);

		const nextDev = config.nextDev;
		if (nextDev) {
			const appDir = config.cwd ? resolve(root, config.cwd) : root;
			if (nextDev.preserveNextEnv !== false) {
				const mod = await import("../../next/next-env-guard");
				closeEnvGuardFn = mod.closeNextEnvGuard;
				mod.closeNextEnvGuard(nextEnvGuards.get(name) ?? null);
				nextEnvGuards.set(name, mod.createNextEnvGuard(appDir));
			}
			if (nextDev.turbopackCache !== false) {
				const { prepareTurbopackCache } =
					await import("../../next/turbopack-cache");
				const publish = prepareTurbopackCache(appDir, {
					adapterPath: nextDev.adapterPath,
					warmPaths: config.warm?.map(warmPathOf),
					onLog: (msg) =>
						output.announce(name, msg, { raw: formatStep(`${name}: ${msg}`) }),
				});
				if (publish) nextCachePublishers.set(name, publish);
				else nextCachePublishers.delete(name);
			}
			if (nextDev.routeHints !== false && !nextRouteHintsMap.has(name)) {
				const { compileNextRoutes, createNextRouteHints } =
					await import("../../next/warm");
				compileNextRoutesFn = compileNextRoutes;
				nextRouteHintsMap.set(name, createNextRouteHints(appDir));
			}
		}

		const spawnOnce = () => {
			// The supervisor's pid once it knows this process (a server
			// its launcher detached included); the child's before that, as
			// it can print before it is registered.
			const replaced = supervisor.has(name)
				? supervisor.life(name).pid
				: undefined;
			let pid: number | undefined;
			const pidOf = () => {
				const known = supervisor.has(name)
					? supervisor.life(name).pid
					: undefined;
				return known !== undefined && known !== replaced ? known : pid;
			};
			let spawned: AppChild | undefined;
			const stopAgain = watchForStopAgain(
				config.stopAgain,
				() => spawned,
				(afterMs) => {
					const text = `still running ${afterMs / 1000}s after it began shutting down: sent SIGTERM again (stopAgain)`;
					output.announce(name, text, {
						raw: formatStep(`${name} ${text}`),
					});
				},
			);
			// Fresh per spawn: a restart waits for its lines again.
			const listeners = [
				onText,
				watchForReady(name, config),
				watchForMilestones(name, config, pidOf),
				stopAgain,
			].filter((listener) => listener !== undefined);
			const child = spawnManagedApp(name, config, root, appEnv(name), {
				attached,
				extraArgs: attached ? extraArgs : [],
				productionBuild,
				waitForExit,
				output,
				onText:
					listeners.length === 0
						? undefined
						: (text) => {
								for (const listener of listeners) listener(text);
							},
				unsetEnv: options.unsetEnv,
			});
			spawned = child;
			pid = child.pid;
			return child;
		};

		const spawnApp = (probationFlag = false) =>
			config.port === undefined
				? spawnOwnedWorker(root, name, spawnOnce, supervisor.signal, {
						allowEarlyExit: probationFlag || spared(name),
					})
				: Promise.resolve(spawnOnce());
		// A respawn first clears what the last process may have left on
		// the app's other ports, and runs lightweight integration respawn prep.
		supervisor.setSpawner(name, async () => {
			await clearExtraPorts(portScope, portsOf(name, config));
			if (options.beforeApp) {
				await options.beforeApp(name, supervisor.signal, { respawn: true });
				supervisor.signal.throwIfAborted();
			}
			return spawnApp();
		});

		const child = await spawnApp(onProbation);
		await supervisor.register(name, child, {
			probation: onProbation,
		});
	}

	async function spawnWave(
		wave: Record<string, ResolvedApp>,
		probation: (name: string) => boolean,
		preloadedOwners?: PortOwnerSnapshot,
	): Promise<void> {
		const { toStart } = await prepareBatchPorts(
			wave,
			probation,
			preloadedOwners,
		);
		await supervisor.race(
			Promise.all(
				toStart.map(([name, config]) =>
					spawnPreparedApp(name, config, probation(name)),
				),
			),
		);
	}

	// `readyWhen`: one promise per process, resolved when its output matches.
	// A fresh scanner per spawn, so a restart waits for the line again; the
	// app's own captures keep theirs, which report a value only when it changes.
	const printedReady = new Map<string, Promise<void>>();

	function watchForReady(
		name: string,
		config: ResolvedApp,
	): ((text: string) => void) | undefined {
		const { readiness } = config;
		if (readiness.kind !== "output") return undefined;

		const printed = Promise.withResolvers<void>();
		printedReady.set(name, printed.promise);

		const scanner = createOutputCaptureScanner({
			ready: { pattern: readiness.pattern, as: "event" },
		});
		let seen = false;

		return (text) => {
			if (!seen && scanner.push(text).length > 0) {
				seen = true;
				printed.resolve();
			}
		};
	}

	/**
	 * `milestones`: a fresh scanner per spawn, each reported under the pid of
	 * the process that printed it.
	 */
	function watchForMilestones(
		name: string,
		config: ResolvedApp,
		pidOf: () => number | undefined,
	): ((text: string) => void) | undefined {
		const report = options.onMilestone;
		if (!report || !config.milestones?.length) return undefined;

		const scanner = createMilestoneScanner(config.milestones);
		return (text) => {
			const reached = scanner.push(text);
			const pid = pidOf();
			if (pid === undefined) return;
			for (const milestone of reached) report(name, pid, milestone);
		};
	}

	/**
	 * `warm`: in the background, each time a process of this run's is ready,
	 * its first start and every restart. Defers initial warm-up until startup
	 * seeding settles when a seed is active alongside apps, unless the app opts
	 * into `warmTiming: "immediate"`.
	 */
	function warm(name: string, life: AppLife): void {
		const config = startable[name];
		const port = ports[name];
		const pid = life.pid;
		if (!config?.warm?.length || port === undefined || pid === undefined) {
			return;
		}
		const processSignal = supervisor.processSignal(name);
		const warmSignal = anySignal(supervisor.signal, processSignal);
		const gate = config.warmSlot
			? <T>(work: () => Promise<T>) =>
					withCheckSlot(`warm ${name}`, work, {
						...processCheckSlot,
						env: { ...process.env },
						pool: "warm-slots",
						signal: warmSignal,
						onWait: (wait) => {
							if (warmSignal.aborted) return;
							const text = formatCheckSlotWait(wait, "warm-slots");
							output.announce(name, text, { raw: formatWait(text) });
						},
					})
			: undefined;
		const origin = `http://${loopbackFor(config.host)}:${port}`;
		const current = () => supervisor.life(name).generation === life.generation;
		const report = (text: string, failed: boolean) =>
			reportStep(name, pid, text, failed);
		const hints = nextRouteHintsMap.get(name);
		const onWarmed = (path: string, requestedAt: number) => {
			const publisher = nextCachePublishers.get(name);
			if (publisher?.(path, requestedAt)) nextCachePublishers.delete(name);
			hints?.observe();
		};
		const compileHints = () => {
			if (!hints || !compileNextRoutesFn || warmSignal.aborted || !current())
				return;
			const routes = hints.read();
			if (routes.length > 0)
				void compileNextRoutesFn(routes, origin, warmSignal);
		};

		const canDefer =
			life.generation === 1 && !startupSeedDone && seedPromise !== undefined;
		if (!canDefer) {
			void warmUp({
				origin,
				paths: config.warm.map(warmPathOf),
				signal: warmSignal,
				current,
				report,
				gate,
				onWarmed,
			}).then(compileHints);
			return;
		}

		const { immediate, afterSeed } = normalizeWarmEntries(
			config.warm,
			config.warmTiming ?? "after-seed",
		);
		const immediateDone =
			immediate.length > 0
				? warmUp({
						origin,
						paths: immediate,
						signal: warmSignal,
						current,
						report,
						gate,
						onWarmed,
					})
				: undefined;
		if (afterSeed.length > 0) {
			const after = immediateDone
				? Promise.all([seedPromise, immediateDone])
				: seedPromise;
			void warmUp({
				origin,
				paths: afterSeed,
				signal: warmSignal,
				current,
				report,
				after,
				gate,
				onWarmed,
			}).then(compileHints);
		} else if (immediateDone) {
			void immediateDone.then(compileHints);
		}
	}

	/**
	 * A step of an app's process `pid` its output does not show (an
	 * integration's rebuild): on its row with its milestones, in its log and
	 * pane, in `buncargo.log`, and printed in stream mode.
	 */
	function reportStep(
		name: string,
		pid: number | undefined,
		text: string,
		failed: boolean,
	): void {
		const line = `${name}: ${text}`;
		const level = failed ? "error" : undefined;
		output.announce(name, text, {
			raw: failed ? formatWarn(line) : formatStep(line),
			...(level ? { level } : {}),
		});
		output.event("buncargo", line, level);
		if (pid === undefined) return;
		options.onMilestone?.(name, pid, failed ? { text, failed } : { text });
	}

	async function waitForPrinted(
		name: string,
		config: ResolvedApp,
		signal: AbortSignal,
	): Promise<void> {
		const printed = printedReady.get(name);
		if (!printed) return;

		const timeoutMs = config.healthTimeout;
		const done = new AbortController();
		const seconds = Math.round(timeoutMs / 1000);
		const pattern =
			config.readiness.kind === "output" ? config.readiness.pattern : "";
		const timedOut = `${name} did not print ${pattern} within ${seconds}s`;

		try {
			await Promise.race([
				printed,
				abortableSleep(timeoutMs, anySignal(signal, done.signal)).then(() => {
					throw new Error(timedOut);
				}),
			]);
		} finally {
			done.abort();
		}
	}

	/**
	 * One readiness wait per process, shared by its wave, the sparing of the
	 * others and the side checks. The app is marked ready the moment it
	 * resolves; it rejects with an `AppFailure` once it cannot be, its process
	 * exiting included.
	 */
	const readiness = new Map<
		string,
		{ generation: number; ready: Promise<void>; fail(error: Error): void }
	>();

	function appReady(name: string): Promise<void> {
		const life = supervisor.life(name);
		const known = readiness.get(name);
		if (known?.generation === life.generation) return known.ready;

		const config = startable[name];
		const processSignal = supervisor.processSignal(name);
		const signal = anySignal(supervisor.signal, processSignal);
		const failed = Promise.withResolvers<never>();
		const reused = life.phase === "reused";

		const check = (async () => {
			signal.throwIfAborted();

			const kind = readinessCheck(config);
			// Reused from another run: nothing of ours to read.
			if (kind === "output" && !reused)
				await waitForPrinted(name, config, signal);
			if (kind === "health") await health({ [name]: config }, signal);

			signal.throwIfAborted();
			// Bound to this process: once it is replaced or stopped, a late
			// step or restart from its integration is dropped.
			const pid = supervisor.life(name).pid;
			await options.onAppReady?.(name, signal, options.watch !== false, {
				step: (text, opts) => {
					if (processSignal.aborted) return;
					reportStep(name, pid, text, opts?.failed === true);
				},
				restart: (reason) =>
					processSignal.aborted
						? Promise.resolve(false)
						: autoRestartApp(name, reason),
			});
			signal.throwIfAborted();
		})();

		const ready = Promise.race([check, failed.promise]).then(
			() => {
				supervisor.ready(name, life.generation);
			},
			(error) => {
				if (supervisor.signal.aborted) throw abortError(supervisor.signal);
				if (
					processSignal.aborted &&
					processSignal.reason instanceof AppStopped
				) {
					return;
				}
				throw toAppFailure(
					name,
					processSignal.aborted ? processSignal.reason : error,
				);
			},
		);
		void ready.catch(() => {});

		readiness.set(name, {
			generation: life.generation,
			ready,
			fail: failed.reject,
		});

		return ready;
	}

	function health(
		app: Record<string, ResolvedApp>,
		signal: AbortSignal,
	): Promise<void> {
		if (waitForHealth) return waitForHealth(app, signal);
		return waitForDevServers(app, ports, {
			verbose: false,
			logReady: false,
			productionBuild,
			signal,
		});
	}

	// An app that drifted to another port fails now rather than when its
	// health check times out. One watcher per wave (or side check), over
	// whichever of its apps are still coming up.
	const driftProbe =
		options.portDrift === false
			? undefined
			: (options.portDrift ?? systemDriftProbe({ root, projectName }));
	function watchDrift(names: readonly string[]): AbortController {
		const done = new AbortController();
		if (!driftProbe) return done;

		// Spawned by this run, listening on a port, and still coming up.
		const targets = () =>
			names.flatMap((name) => {
				const { phase, pid, generation } = supervisor.life(name);
				const config = startable[name];
				const port = ports[name];
				const listens =
					config?.port !== undefined && config.readiness.kind !== "none";
				const checking = readiness.get(name)?.generation === generation;

				if (!listens || !checking || phase !== "starting") return [];
				if (pid === undefined || port === undefined) return [];

				return [{ name, pid, port }];
			});

		void watchPortDrift(
			targets,
			driftProbe,
			anySignal(supervisor.signal, done.signal),
			(name, message) =>
				readiness.get(name)?.fail(new AppFailure(name, "not-ready", message)),
		);

		return done;
	}

	/**
	 * A non-essential app, or a restarted one, is checked on the side, one
	 * check per process: its exit or replacement ends the check quietly (the
	 * exit is reported), so a check that outlives the process cannot report
	 * the next one (or a dead one) as ready. One that fails parks the app, or
	 * ends the run as it would have at start.
	 */
	function checkOnTheSide(name: string, ownDriftWatch: boolean): void {
		if (supervisor.signal.aborted) return;

		const processSignal = supervisor.processSignal(name);
		const drift = ownDriftWatch ? watchDrift([name]) : undefined;

		void appReady(name)
			.catch((error) => {
				if (supervisor.signal.aborted || processSignal.aborted) return;
				return supervisor.fail([toAppFailure(name, error)]);
			})
			.catch((error) => supervisor.controller.abort(error))
			.finally(() => drift?.abort());
	}

	/**
	 * An app's `watch` watcher. Only for an app this run spawned: a reused
	 * one has nothing here to restart.
	 */
	function watchFiles(name: string): void {
		const config = startable[name];
		if (options.watch === false || !config?.watch) return;
		if (pids[name] === undefined) return;

		watchApp({
			name,
			dir: config.cwd ? resolve(root, config.cwd) : root,
			config: config.watch,
			signal: supervisor.signal,
			onChange: (reason) => {
				void autoRestartApp(name, reason).catch(() => {});
			},
		});
	}

	/** {@link watchFiles} for an app started late: a watcher it cannot have is said, not fatal. */
	function watchLateFiles(name: string): void {
		try {
			watchFiles(name);
		} catch (error) {
			const text = `Not watching ${name}'s files: ${toError(error).message}`;
			output.announce(name, text, { raw: formatWarn(text), level: "warn" });
		}
	}

	/** See {@link SessionControls.start}. */
	async function startLate(
		apps: Record<string, ResolvedApp>,
		lateOptions?: { initialPortOwners?: PortOwnerSnapshot },
	): Promise<readonly string[]> {
		supervisor.signal.throwIfAborted();
		const fresh = Object.fromEntries(
			Object.entries(startableApps(apps, productionBuild)).filter(
				([name]) => !supervisor.has(name),
			),
		);
		if (Object.keys(fresh).length === 0) return [];

		const loaded = await loadStartSecrets(
			fresh,
			(name) => resolveAppEnv(envVarsByApp, name),
			{ signal: supervisor.signal },
		);
		supervisor.signal.throwIfAborted();

		// Another start may have taken one on while the secrets loaded.
		const names: string[] = [];
		for (const [name, config] of Object.entries(fresh)) {
			if (supervisor.has(name)) continue;
			names.push(name);
			secrets[name] = loaded[name] ?? {};
			startable[name] = config;
			supervisor.add(name, { ...supervised(config, name), optional: true });
			// Its row says so before it spawns, which may wait on a layer.
			output.state(name, { state: "starting" });
		}

		// The run went on without them: whatever goes wrong fails them, not it.
		void spawnLate(pick(fresh, names), lateOptions?.initialPortOwners).catch(
			async (error) => {
				if (supervisor.signal.aborted) return;
				const pending = names.filter(
					(name) => supervisor.life(name).phase !== "down",
				);
				await supervisor.fail(pending.map((name) => toAppFailure(name, error)));
			},
		);
		return names;
	}

	/**
	 * Spawn apps taken on after startup, a `startAfter` layer at a time. One
	 * that does not come up is parked like any spared app, and what was still
	 * to spawn after it is failed, naming it.
	 */
	async function spawnLate(
		apps: Record<string, ResolvedApp>,
		initialPortOwners?: PortOwnerSnapshot,
	): Promise<void> {
		const order = planSpawnOrder(apps, false);
		const layers = [
			...order.beforeBarrier,
			...order.beforeTunnels,
			...order.afterTunnels,
		]
			.map((layer) => Object.keys(layer))
			.filter((names): names is [string, ...string[]] => names.length > 0);

		const notStarted = (names: readonly string[], cause: string) =>
			names.map(
				(name) =>
					new AppFailure(
						name,
						"start",
						`${name} did not start: ${cause} did not come up`,
					),
			);
		const later = (index: number) => layers.slice(index + 1).flat();

		for (const [index, names] of layers.entries()) {
			try {
				await spawnWave(
					pick(apps, names),
					() => false,
					index === 0 ? initialPortOwners : undefined,
				);
			} catch (error) {
				if (supervisor.signal.aborted) return;

				const failure = toAppFailure(names[0], error);
				const unspawned = names.filter(
					(name) =>
						name !== failure.app && supervisor.life(name).generation === 0,
				);
				await supervisor.fail([
					failure,
					...notStarted([...unspawned, ...later(index)], failure.app),
				]);
				return;
			}

			for (const name of names) watchLateFiles(name);

			if (index === layers.length - 1) {
				for (const name of names) checkOnTheSide(name, true);
				return;
			}

			const drift = watchDrift(names);
			try {
				const results = await supervisor.race(
					Promise.allSettled(names.map(appReady)),
				);
				const failures = names.flatMap((name, at) => {
					const result = results[at];
					return result?.status === "rejected"
						? [toAppFailure(name, result.reason)]
						: [];
				});
				if (failures.length > 0) {
					const cause = failures.map((failure) => failure.app).join(", ");
					await supervisor.fail([
						...failures,
						...notStarted(later(index), cause),
					]);
					return;
				}
			} finally {
				drift.abort();
			}
		}
	}

	async function startPhase(
		phaseApps: Record<string, ResolvedApp>,
	): Promise<void> {
		const dag = planPhaseDag(phaseApps);
		const { names } = dag;
		if (names.length === 0) return;

		supervisor.signal.throwIfAborted();

		const spareOthers = options.keepOthersOnFailure === true;
		const essentialSet = new Set(
			names.filter((name) => supervisor.life(name).standing !== "optional"),
		);

		// Until it is up, an essential app's crash parks it rather than ending
		// the run. Not the attached app: quitting it ends the run, booted or not.
		const probation = (name: string) =>
			spareOthers && essentialSet.has(name) && name !== attachedName;
		const needsServices = (name: string) =>
			options.servicesReady !== undefined &&
			(phaseApps[name]?.requiredServices?.length ?? 0) > 0;

		const drift = watchDrift(names);
		const slowWait = verbose
			? setTimeout(() => {
					const text = "Waiting for servers to be ready...";
					output.announce("buncargo", text, { raw: formatWait(text) });
				}, SLOW_STEP_MS)
			: undefined;

		const spawned = new Set<string>();
		const ready = new Set<string>();
		const blocked = new Set<string>();
		const failures: AppFailure[] = [];
		const uncheckedLeaf: string[] = [];
		const inFlight = new Set<Promise<void>>();
		let phaseFailed = false;
		const settled = Promise.withResolvers<void>();
		void settled.promise.catch(() => {});

		const hasPendingServiceWaiters = () =>
			!servicesAreReady &&
			names.some(
				(name) =>
					!spawned.has(name) && !blocked.has(name) && needsServices(name),
			);

		const checkSettled = () => {
			if (!phaseFailed && inFlight.size === 0 && !hasPendingServiceWaiters()) {
				settled.resolve();
			}
		};

		const failPhase = (error: unknown) => {
			if (phaseFailed) return;
			phaseFailed = true;
			settled.reject(error);
		};

		const track = (promise: Promise<void>) => {
			inFlight.add(promise);
			void promise.finally(() => {
				inFlight.delete(promise);
				checkSettled();
			});
		};

		const canSpawn = (name: string) =>
			!spawned.has(name) &&
			!blocked.has(name) &&
			(!needsServices(name) || servicesAreReady) &&
			(dag.deps.get(name) ?? []).every((dep) => ready.has(dep));

		const recordAppFailure = (name: string, error: unknown) => {
			if (supervisor.signal.aborted) return;
			const failure = toAppFailure(name, error);
			failures.push(failure);
			for (const dep of transitiveDependents(dag, name)) {
				blocked.add(dep);
			}
			if (!spareOthers) {
				failPhase(failure);
			}
		};

		const trackAppReadiness = (name: string) => {
			const isEssential = essentialSet.has(name);
			const hasDependents = (dag.dependents.get(name)?.length ?? 0) > 0;
			const isChecked = readinessCheck(startable[name]) !== "none";

			if (!isEssential && !hasDependents) {
				// A non-essential app never holds the run up.
				checkOnTheSide(name, false);
				return;
			}
			if (!isEssential && hasDependents) {
				checkOnTheSide(name, false);
				ready.add(name);
				launchReadyBatch();
				return;
			}
			if (!isChecked && !hasDependents) {
				// A worker or `healthEndpoint: false` app without `readyWhen` or
				// in-phase dependents stays on probation until checked apps settle.
				uncheckedLeaf.push(name);
				return;
			}

			const readyTask = appReady(name).then(
				() => {
					ready.add(name);
					launchReadyBatch();
				},
				(error) => recordAppFailure(name, error),
			);
			track(readyTask);
		};

		const launchReadyBatch = () => {
			if (phaseFailed || supervisor.signal.aborted) {
				checkSettled();
				return;
			}

			const eligible = names.filter(canSpawn);
			if (eligible.length === 0) {
				checkSettled();
				return;
			}

			for (const name of eligible) spawned.add(name);
			const batch = pick(phaseApps, eligible);

			const spawnTask = (async () => {
				const { toStart, reused } = await prepareBatchPorts(batch, probation);
				if (phaseFailed || supervisor.signal.aborted) return;

				for (const name of reused) {
					trackAppReadiness(name);
				}

				// Each app runs its own `beforeApp`, `prebuild`, spawn and readiness
				// independently so a slow prebuild never holds back unrelated siblings.
				for (const [name, config] of toStart) {
					const nodeTask = (async () => {
						try {
							await spawnPreparedApp(name, config, probation(name));
						} catch (error) {
							if (supervisor.signal.aborted) return;
							if (!spareOthers) {
								failPhase(error);
								return;
							}
							recordAppFailure(name, error);
							return;
						}
						if (phaseFailed || supervisor.signal.aborted) return;
						trackAppReadiness(name);
					})();
					track(nodeTask);
				}
			})().catch((error) => {
				if (!supervisor.signal.aborted) failPhase(error);
			});

			track(spawnTask);
		};

		const onServicesReady = () => launchReadyBatch();
		if (!servicesAreReady) {
			serviceReadyListeners.push(onServicesReady);
		}

		try {
			launchReadyBatch();
			await supervisor.race(settled.promise);

			if (uncheckedLeaf.length > 0 && !supervisor.signal.aborted) {
				const results = spareOthers
					? await supervisor.race(
							Promise.allSettled(uncheckedLeaf.map(appReady)),
						)
					: await supervisor
							.race(Promise.all(uncheckedLeaf.map(appReady)))
							.then(() => []);
				for (const [index, result] of results.entries()) {
					if (result.status === "rejected") {
						failures.push(toAppFailure(uncheckedLeaf[index], result.reason));
					}
				}
			}

			await supervisor.fail(failures);
		} catch (error) {
			// The run's end, or the first app that did not come up.
			if (!supervisor.signal.aborted && error instanceof AppFailure)
				await supervisor.fail([error]);

			throw supervisor.signal.aborted ? abortError(supervisor.signal) : error;
		} finally {
			const idx = serviceReadyListeners.indexOf(onServicesReady);
			if (idx !== -1) serviceReadyListeners.splice(idx, 1);
			clearTimeout(slowWait);
			drift.abort();
		}

		supervisor.signal.throwIfAborted();
	}

	// Every resource owned by this server session, closed LIFO on exit, error,
	// or (for a handed-off library `start()`) once the background session ends.
	const sessionScope = new ResourceScope();
	sessionScope.defer(() => closeOwnOutput());
	sessionScope.defer(() => interrupts.dispose());
	sessionScope.defer(() => supervisor.dispose());
	sessionScope.defer(() => reactiveTasks?.stop());
	sessionScope.defer(() => closeNextEnvGuards());
	sessionScope.defer(() => supervisor.stop());

	let closeOnExit = false;
	try {
		overlapTask?.startIfReady();

		await startPhase(mergePhaseLayers(order.beforeBarrier));
		if (afterAppsTask?.beforeOtherApps) {
			try {
				await supervisor.race(afterAppsTask.run(supervisor.signal));
				barrierSeed?.resolve();
			} catch (error) {
				barrierSeed?.reject(error);
				throw error;
			}
		}

		// Within each phase, each app spawns as soon as its own `startAfter`
		// prerequisites are ready (and `servicesReady` if it declares `requiredServices`).
		await startPhase(mergePhaseLayers(order.beforeTunnels));

		if (onAfterWave1) {
			await supervisor.race(onAfterWave1(supervisor.signal));
		}

		await startPhase(mergePhaseLayers(order.afterTunnels));

		supervisor.signal.throwIfAborted();

		if (options.servicesReady) {
			await supervisor.race(options.servicesReady);
		}

		if (overlapTask) {
			await overlapTask.wait();
		}

		// After startup, so a save mid-start cannot race the first health check.
		for (const name of Object.keys(startable)) watchFiles(name);

		// Arm reactive task file watchers (unless --no-watch) and any tasks
		// whose prerequisite apps were already healthy via reuse.
		reactiveTasks?.arm();

		// Armed before `onReady` so external watchers (such as cross-repo links
		// started by `--with-links`) never miss a fast companion transition.
		options.onReadyWatch?.(
			{
				restart: autoRestartApp,
				announce: (target, text) =>
					output.announce(target, text, { raw: formatStep(text) }),
				ownedApps: () =>
					Object.keys(startable).filter((name) => pids[name] !== undefined),
				start: startLate,
			},
			supervisor.signal,
		);

		if (options.onReady) {
			await supervisor.race(
				Promise.resolve().then(() => options.onReady?.(supervisor.signal)),
			);
		}

		if (waitForExit) {
			await supervisor.wait();
			closeOnExit = true;
		} else {
			// Transfer ownership of the session resources into the background
			// closer so `stopDevServers()` awaits full teardown later.
			const handoff = sessionScope.move();
			const closing = (async () => {
				try {
					await supervisor.wait();
				} catch (error) {
					if (!isCancellation(error, options.signal)) {
						if (options.onFailure) {
							options.onFailure(error);
						} else {
							console.error(error);
						}
					}
				} finally {
					await handoff.close({ ok: true });
				}
			})().catch((error) => console.error(error));
			supervisor.closeWith(closing);
		}
	} catch (error) {
		overlapTask?.cancel(error);
		await overlapTask?.settled();
		try {
			await sessionScope.close(scopeFailure(error, supervisor.signal));
		} catch (cleanupError) {
			throw new AggregateError(
				[error, cleanupError],
				"App startup or shutdown failed",
			);
		}

		if (error instanceof RunInterrupted) {
			await onSignal?.();
			return pids;
		}

		throw error;
	}

	if (closeOnExit) {
		await sessionScope.close({ ok: true });
	}
	return pids;
}
