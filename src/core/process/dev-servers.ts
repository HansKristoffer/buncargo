import { resolve } from "node:path";
import { anySignal, mapValues, pick, toError, typedSwitch } from "hanzio";
import type { ContainerRuntimeAdapter } from "../../container-runtime/types";
import type { NextRouteHints } from "../../next/warm";
import { startableApps } from "../../planning";
import type {
	AppReadyTools,
	PortAllocationMode,
	ResolvedApp,
} from "../../types";
import { abortError, withDeadline, withSignal } from "../deadline";
import { readEnvOverrides, warnShadowedSecrets } from "../env-overrides";
import { isCancellation, isTimeoutError } from "../errors";
import { allocatedExtraPorts } from "../port-allocation";
import { appPorts } from "../ports";
import { ResourceScope } from "../scope";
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
import { systemDriftProbe, watchPortDrift } from "./port-drift";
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
import { planSpawnOrder } from "./start-order";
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
	/** The config's `unsetEnv`, kept from every app and prebuild. */
	unsetEnv?: readonly string[];
	skipContainers?: boolean;
	signal?: AbortSignal;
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
	 * Hold `needsPublicUrls` apps back for wave 2. Default: false.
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
	 * The health check, asked for one app at a time: the app is ready when it
	 * resolves. Quiet: the run reports readiness itself.
	 */
	waitForHealth: (
		apps: Record<string, ResolvedApp>,
		signal: AbortSignal,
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
	name: string,
	app: SupervisedApp,
	owners: PortOwnerSnapshot,
): Promise<"reuse" | "start"> {
	if (app.port === undefined) return "start";

	const decision = await preparePort(scope, name, app, app.port, owners);
	if (decision === "reuse") return "reuse";

	await clearExtraPorts(scope, name, app, owners);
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
	name: string,
	app: SupervisedApp,
	preloadedOwners?: PortOwnerSnapshot,
): Promise<void> {
	const busyExtras = app.extraPorts.filter(
		(extra) => !preloadedOwners || preloadedOwners.isBusy(extra),
	);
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
		await preparePort(scope, name, app, extra, owners);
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
	name: string,
	app: SupervisedApp,
	port: number,
	owners: Pick<PortOwnerSnapshot, "owner">,
): Promise<"reuse" | "start"> {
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
				HOLDER_RECHECK_MS,
			);
			if (current && classify(scope, current) === "fail") {
				throw new AppFailure(name, "start", describe(current));
			}
			// Gone, or since taken by something this run may reuse or stop.
			return preparePort(scope, name, app, port, { owner: () => current });
		},
		kill: async (): Promise<"start"> => {
			const released = await killPortOwner(port, {
				verbose: scope.verbose,
				runtime,
				skipContainers,
				timeout: app.graceMs,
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
	options: { signal: AbortSignal | undefined; onWait?: (ms: number) => void },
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

/** Whether an app has something to pass before it is ready: being alive is no check. */
function hasReadinessCheck(config: ResolvedApp): boolean {
	return typedSwitch(config.readiness.kind, {
		http: () => true,
		output: () => true,
		alive: () => false,
		none: () => false,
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
 * `run`, started the moment every app in `waitingOn` is ready, beside whatever
 * is still starting. Its failure ends the run; closing `scope` cancels it and
 * waits for it to drain.
 */
function forkOnceReady(
	scope: ResourceScope,
	supervisor: AppSupervision,
	waitingOn: readonly string[],
	run: (signal: AbortSignal) => Promise<void>,
) {
	const pending = new Set(waitingOn);
	const allReady = Promise.withResolvers<void>();
	if (pending.size === 0) allReady.resolve();

	const task = scope.fork(
		async (signal) => {
			await withSignal(allReady.promise, signal);
			await run(signal);
		},
		{ parent: supervisor.signal },
	);
	void task.promise.catch((error) => supervisor.controller.abort(error));

	return {
		done: task.promise,
		onAppReady(name: string) {
			if (pending.delete(name) && pending.size === 0) allReady.resolve();
		},
		async wait() {
			if (pending.size > 0) {
				throw new Error(
					`Prerequisite app(s) did not become ready: ${[...pending].join(", ")}`,
				);
			}
			await supervisor.race(task.promise);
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
	computedEnv: (name: string) => Record<string, string>,
	ports: Record<string, number>,
	options: StartDevServersOptions,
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
		deferPublicUrlApps = false,
		onCapture,
		afterAppsTask,
	} = options;

	const startable = startableApps(apps, productionBuild);

	// Here rather than in the environment layer: every spawner (the
	// environment's `spawn()`, used by `start()` and the CLI) goes through this
	// function, so no caller can miss it.
	const secrets = await loadStartSecrets(startable, computedEnv, {
		signal: options.signal,
		onWait: (ms) => options.onPhase?.("secrets", ms),
	});

	warnShadowedSecrets(
		root,
		readEnvOverrides(root),
		Object.values(secrets).flatMap((values) => Object.keys(values)),
	);

	const appEnv = (name: string) => {
		const env = { ...secrets[name], ...computedEnv(name) };
		options.onAppEnv?.(name, env);
		return env;
	};

	const order = planSpawnOrder(
		startable,
		deferPublicUrlApps,
		afterAppsTask?.beforeOtherApps ? afterAppsTask.apps : undefined,
	);
	const taskNames = options.reactiveTasks
		? Object.keys(options.reactiveTasks.tasks)
		: [];
	const nameWidth = prefixWidth([...Object.keys(startable), ...taskNames]);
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
	let afterApps: ReturnType<typeof forkOnceReady> | undefined;
	let reactiveTasks: ReactiveTaskRunner | undefined;

	const supervised = (config: ResolvedApp, name: string): SupervisedApp => ({
		optional: !config.essential,
		worker: config.port === undefined,
		checked: hasReadinessCheck(config),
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
		keepOthersOnFailure: options.keepOthersOnFailure,
		requiredBy: afterAppsTask
			? [{ label: afterAppsTask.label, apps: afterAppsTask.apps }]
			: undefined,
		clearLeftovers: (appPorts, graceMs) =>
			clearLeftovers(appPorts, {
				graceMs,
				root,
				projectName,
				runtime: options.runtime,
			}),
		onPhase: (name, life, previous, event) => {
			if (life.phase === "ready" && previous.phase !== "ready") {
				afterApps?.onAppReady(name);
				void warm(name, life);
			}
			reactiveTasks?.onAppPhase(name, life.phase, previous.phase);
			showPhase(name, life, previous, event);
			return options.onAppPhase?.(name, life, previous);
		},
		onNotice: (name, text) =>
			output.announce(name, text, { raw: formatWarn(text), level: "warn" }),
	});

	reactiveTasks = createReactiveTasks(options.reactiveTasks, {
		root,
		output,
		signal: supervisor.signal,
		watch: options.watch,
		unsetEnv: options.unsetEnv,
	});

	/** Closes the guard on each Next app's `next-env.d.ts`. */
	const nextEnvGuards = new Map<string, () => void>();
	const closeNextEnvGuards = () => {
		for (const close of nextEnvGuards.values()) close();
		nextEnvGuards.clear();
	};
	supervisor.signal.addEventListener("abort", closeNextEnvGuards, {
		once: true,
	});

	// Every resource owned by this server session, closed LIFO on exit, error,
	// or (for a handed-off library `start()`) once the background session ends.
	const sessionScope = new ResourceScope();
	sessionScope.defer(() => closeOwnOutput());
	sessionScope.defer(() => interrupts.dispose());
	sessionScope.defer(() => supervisor.dispose());
	sessionScope.defer(() => reactiveTasks?.stop());
	sessionScope.defer(() => closeNextEnvGuards());
	sessionScope.defer(() => supervisor.stop());

	if (afterAppsTask) {
		afterApps = forkOnceReady(
			sessionScope,
			supervisor,
			afterAppsTask.apps.filter((name) => name in startable),
			afterAppsTask.run,
		);
	}

	/** The startup seed until it settles: an app's first warm-up waits for it. */
	let runningSeed = afterApps?.done ?? options.seedSettled;
	const seedSettled = () => {
		runningSeed = undefined;
	};
	void runningSeed?.then(seedSettled, seedSettled);

	let servicesAreReady = options.servicesReady === undefined;
	void options.servicesReady?.then(
		() => {
			servicesAreReady = true;
		},
		(error) => supervisor.controller.abort(error),
	);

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

	const firstSpawns = new Map<string, Promise<boolean>>();
	// A replaced app is ready again the way it was the first time: checked
	// on the side, so a failing restart never stalls the others.
	const restartApp = async (name: string, reason?: string) => {
		// Never spawned (a later layer whose prerequisite did not come up, or
		// its port was held): a restart is its first spawn, one at a time.
		const spawning = firstSpawns.get(name);
		if (spawning) return spawning;

		const life = supervisor.has(name) ? supervisor.life(name) : undefined;
		if (life?.generation === 0 && life.phase === "down") {
			const first = spawnLate([name])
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

	/**
	 * Free the ports of the apps about to spawn, all from one reading of who
	 * holds them. Taken now unless `freshOwners` was just read: a later batch
	 * spawns after tunnels have opened and earlier servers have bound their
	 * ports. Returns the apps that are up already, which this run reuses.
	 */
	async function prepareBatchPorts(
		names: readonly string[],
		freshOwners: PortOwnerSnapshot | undefined,
	): Promise<ReadonlySet<string>> {
		supervisor.signal.throwIfAborted();

		const owners =
			freshOwners ??
			(await createPortOwnerSnapshotAsync({
				signal: supervisor.signal,
				runtime: options.runtime,
				skipContainers: options.skipContainers,
				ports: names.flatMap((name) => appPorts(supervisor.spec(name))),
			}));

		const reused = new Set<string>();
		for (const name of names) {
			const app = supervisor.spec(name);
			const prepared = await prepareAppPort(portScope, name, app, owners);
			supervisor.signal.throwIfAborted();
			if (prepared === "start") continue;

			if (verbose) {
				const text = `♻️  Reusing existing process on port ${ports[name]} (${name})`;
				output.announce(name, text, { raw: formatStep(text) });
			}

			supervisor.reuse(name);
			reused.add(name);
		}
		return reused;
	}

	/** Prepare (integration `beforeApp` + `prebuild`), spawn and register one app. */
	async function spawnPreparedApp(name: string): Promise<void> {
		const config = startable[name];

		supervisor.signal.throwIfAborted();
		await options.beforeApp?.(name, supervisor.signal);
		supervisor.signal.throwIfAborted();
		if (config.prebuild) {
			await runPrebuild(name, config, root, appEnv(name), {
				signal: supervisor.signal,
				output,
				unsetEnv: options.unsetEnv,
			});
			supervisor.signal.throwIfAborted();
		}
		await prepareNextDev(name, config);

		const onText = scannerFor(name, config);
		const spawnOnce = (): AppChild => {
			// The supervisor's pid once it knows this process (a server
			// its launcher detached included); the child's before that, as
			// it can print before it is registered.
			const replaced = supervisor.life(name).pid;
			let child: AppChild | undefined;
			const pidOf = () => {
				const { pid } = supervisor.life(name);
				return pid === replaced ? child?.pid : pid;
			};
			const stopAgain = watchForStopAgain(
				config.stopAgain,
				() => child,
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
			child = spawnManagedApp(name, config, root, appEnv(name), {
				attached: name === attachedName,
				extraArgs,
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
			return child;
		};

		const spawnApp = async (): Promise<AppChild> =>
			config.port === undefined
				? spawnOwnedWorker(root, name, spawnOnce, supervisor.signal, {
						allowEarlyExit: supervisor.spares(name),
					})
				: spawnOnce();
		// A respawn first clears what the last process may have left on
		// the app's other ports, and runs lightweight integration respawn prep.
		supervisor.setSpawner(name, async () => {
			await clearExtraPorts(portScope, name, supervisor.spec(name));
			await options.beforeApp?.(name, supervisor.signal, { respawn: true });
			supervisor.signal.throwIfAborted();
			return spawnApp();
		});

		await supervisor.register(name, await spawnApp());
	}

	/** Publishes a Next app's Turbopack cache, until it has. */
	const nextCachePublishers = new Map<
		string,
		(route: string, requestedAt?: number) => boolean
	>();
	const nextRouteHints = new Map<string, NextRouteHints>();

	/** What `nextDev` asks for beside a Next app, before it spawns. */
	async function prepareNextDev(
		name: string,
		{ nextDev, cwd, warm: warmPaths }: ResolvedApp,
	): Promise<void> {
		if (!nextDev) return;

		const appDir = resolve(root, cwd ?? ".");
		if (nextDev.preserveNextEnv !== false) {
			const { closeNextEnvGuard, createNextEnvGuard } =
				await import("../../next/next-env-guard");
			nextEnvGuards.get(name)?.();
			const guard = createNextEnvGuard(appDir);
			nextEnvGuards.set(name, () => closeNextEnvGuard(guard));
		}
		if (nextDev.turbopackCache !== false) {
			const { prepareTurbopackCache } =
				await import("../../next/turbopack-cache");
			const publish = prepareTurbopackCache(appDir, {
				adapterPath: nextDev.adapterPath,
				warmPaths: warmPaths?.map(warmPathOf),
				onLog: (msg) =>
					output.announce(name, msg, { raw: formatStep(`${name}: ${msg}`) }),
			});
			if (publish) nextCachePublishers.set(name, publish);
			else nextCachePublishers.delete(name);
		}
		if (nextDev.routeHints !== false && !nextRouteHints.has(name)) {
			const { createNextRouteHints } = await import("../../next/warm");
			nextRouteHints.set(name, createNextRouteHints(appDir));
		}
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
	 * its first start and every restart. The first start's waits until startup
	 * seeding settles when a seed is active alongside apps, unless the app or
	 * the path opts into `"immediate"`.
	 */
	async function warm(name: string, life: AppLife): Promise<void> {
		const config = startable[name];
		const port = ports[name];
		const { pid } = life;
		if (!config.warm?.length || port === undefined || pid === undefined) return;

		const signal = anySignal(supervisor.signal, supervisor.processSignal(name));
		const slots = config.warmSlot ? await import("../check-slots") : undefined;
		const gate =
			slots &&
			(<T>(work: () => Promise<T>) =>
				slots.withCheckSlot(`warm ${name}`, work, {
					...slots.processCheckSlot,
					env: { ...process.env },
					pool: "warm-slots",
					signal,
					onWait: (wait) => {
						if (signal.aborted) return;
						const text = slots.formatCheckSlotWait(wait, "warm-slots");
						output.announce(name, text, { raw: formatWait(text) });
					},
				}));
		const origin = `http://${loopbackFor(config.host)}:${port}`;
		const current = () => supervisor.life(name).generation === life.generation;
		const hints = nextRouteHints.get(name);
		const request = (paths: readonly string[], after?: Promise<unknown>) =>
			warmUp({
				origin,
				paths,
				after,
				signal,
				current,
				report: (text, failed) => reportStep(name, pid, text, failed),
				gate,
				onWarmed: (path, requestedAt) => {
					const published = nextCachePublishers.get(name)?.(path, requestedAt);
					if (published) nextCachePublishers.delete(name);
					hints?.observe();
				},
			});

		const seed = life.generation === 1 ? runningSeed : undefined;
		if (seed) {
			const { immediate, afterSeed } = normalizeWarmEntries(
				config.warm,
				config.warmTiming ?? "after-seed",
			);
			if (immediate.length > 0) await request(immediate);
			if (afterSeed.length > 0) await request(afterSeed, seed);
		} else {
			await request(config.warm.map(warmPathOf));
		}

		if (!hints || signal.aborted || !current()) return;
		const { compileNextRoutes } = await import("../../next/warm");
		await compileNextRoutes(hints.read(), origin, signal);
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
			level,
		});
		output.event("buncargo", line, level);
		if (pid === undefined) return;
		options.onMilestone?.(name, pid, failed ? { text, failed } : { text });
	}

	async function waitForPrinted(
		name: string,
		pattern: RegExp,
		signal: AbortSignal,
	): Promise<void> {
		const printed = printedReady.get(name);
		if (!printed) return;

		const timeoutMs = startable[name].healthTimeout;
		try {
			await withDeadline(() => printed, timeoutMs, signal);
		} catch (error) {
			if (!isTimeoutError(error)) throw error;
			const seconds = Math.round(timeoutMs / 1000);
			throw new Error(`${name} did not print ${pattern} within ${seconds}s`);
		}
	}

	/**
	 * One readiness wait per process, shared by its wave and the side checks.
	 * The app is marked ready the moment it resolves; it rejects with an
	 * `AppFailure` once it cannot be, its process exiting included.
	 */
	const readiness = new Map<
		string,
		{ generation: number; ready: Promise<void>; fail(error: Error): void }
	>();

	function processReady(name: string): Promise<void> {
		const { generation, phase } = supervisor.life(name);
		const known = readiness.get(name);
		if (known?.generation === generation) return known.ready;

		const config = startable[name];
		const processSignal = supervisor.processSignal(name);
		const signal = anySignal(supervisor.signal, processSignal);
		const failed = Promise.withResolvers<never>();

		const check = (async () => {
			signal.throwIfAborted();

			// Reused from another run: nothing of ours to read.
			if (config.readiness.kind === "output" && phase !== "reused")
				await waitForPrinted(name, config.readiness.pattern, signal);
			if (config.readiness.kind === "http")
				await options.waitForHealth({ [name]: config }, signal);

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
				supervisor.ready(name, generation);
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

		readiness.set(name, { generation, ready, fail: failed.reject });

		return ready;
	}

	/**
	 * {@link processReady}, whichever process that is: one restarted while it
	 * came up (`restartOn`, `buncargo restart`) leaves the answer to its
	 * replacement.
	 */
	async function appReady(name: string): Promise<void> {
		for (;;) {
			try {
				return await processReady(name);
			} catch (error) {
				const isRestarting = supervisor.life(name).phase === "restarting";
				// A run that ends mid-restart leaves the app in that phase for good.
				if (!isRestarting || supervisor.signal.aborted) throw error;

				await supervisor.settled(name);
				const failure = supervisor.life(name).end?.failure;
				if (failure) throw failure;
			}
		}
	}

	// An app that drifted to another port fails now rather than when its
	// health check times out. One watcher per wave (or side check), over
	// whichever of its apps are still coming up.
	const driftProbe = systemDriftProbe({ root, projectName });
	function watchDrift(names: readonly string[]): AbortController {
		const done = new AbortController();

		// Spawned by this run, listening on a port, and still coming up.
		const targets = () =>
			names.flatMap((name) => {
				const { phase, pid, generation } = supervisor.life(name);
				const config = startable[name];
				const port = ports[name];
				const listens =
					config.port !== undefined && config.readiness.kind !== "none";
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

		void processReady(name)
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
		if (options.watch === false || !config.watch) return;
		if (pids[name] === undefined) return;

		watchApp({
			name,
			dir: resolve(root, config.cwd ?? "."),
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

		const loaded = await loadStartSecrets(fresh, computedEnv, {
			signal: supervisor.signal,
		});
		supervisor.signal.throwIfAborted();

		// Another start may have taken one on while the secrets loaded.
		const names = Object.keys(fresh).filter((name) => !supervisor.has(name));
		for (const name of names) {
			secrets[name] = loaded[name] ?? {};
			startable[name] = fresh[name];
			supervisor.add(name, {
				...supervised(fresh[name], name),
				optional: true,
			});
			// Its row says so before it spawns, which may wait on a layer.
			output.state(name, { state: "starting" });
		}

		// The run went on without them: whatever goes wrong fails them, not it.
		void spawnLate(names, lateOptions?.initialPortOwners).catch(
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

	/** What each of `names` failed at `work` with, in their order. */
	async function failuresOf(
		names: readonly string[],
		work: (name: string) => Promise<void>,
	): Promise<AppFailure[]> {
		const results = await supervisor.race(Promise.allSettled(names.map(work)));
		return results.flatMap((result, index) =>
			result.status === "rejected"
				? [toAppFailure(names[index], result.reason)]
				: [],
		);
	}

	/**
	 * Spawn apps taken on after startup, a `startAfter` layer at a time. One
	 * that does not come up is parked like any spared app, and what was still
	 * to spawn after it is failed, naming it.
	 */
	async function spawnLate(
		names: readonly string[],
		initialPortOwners?: PortOwnerSnapshot,
	): Promise<void> {
		const layers = planSpawnOrder(pick(startable, names), false).beforeTunnels;

		for (const [index, layer] of layers.entries()) {
			const later = layers.slice(index + 1).flat();
			let failures: AppFailure[];
			try {
				const freshOwners = index === 0 ? initialPortOwners : undefined;
				const reused = await prepareBatchPorts(layer, freshOwners);
				const toSpawn = layer.filter((name) => !reused.has(name));
				failures = await failuresOf(toSpawn, spawnPreparedApp);
			} catch (error) {
				if (supervisor.signal.aborted) return;
				failures = [toAppFailure(layer[0], error)];
			}

			const running = layer.filter(
				(name) => supervisor.life(name).generation > 0,
			);
			for (const name of running) watchLateFiles(name);

			if (failures.length === 0 && later.length > 0) {
				const drift = watchDrift(layer);
				failures = await failuresOf(layer, appReady).finally(() =>
					drift.abort(),
				);
			} else {
				for (const name of running) checkOnTheSide(name, true);
			}
			if (failures.length === 0) continue;

			const failed = failures.map(({ app }) => app);
			const cause = failed.join(", ");
			const notStarted = [...layer, ...later]
				.filter((name) => !running.includes(name) && !failed.includes(name))
				.map((name) => {
					const message = `${name} did not start: ${cause} did not come up`;
					return new AppFailure(name, "start", message);
				});
			await supervisor.fail([...failures, ...notStarted]);
			return;
		}
	}

	/** The CLI's reading from just before the first spawn: the first batch's, and no later one's. */
	let initialPortOwners = options.initialPortOwners;

	/**
	 * Bring up one phase. Each app spawns as soon as its own `startAfter`
	 * prerequisites are up (and `servicesReady`, if it declares
	 * `requiredServices`), never waiting for an unrelated peer.
	 */
	async function startPhase(layers: readonly string[][]): Promise<void> {
		const names = layers.flat();
		if (names.length === 0) return;

		supervisor.signal.throwIfAborted();

		const drift = watchDrift(names);
		const slowWait = verbose
			? setTimeout(() => {
					const text = "Waiting for servers to be ready...";
					output.announce("buncargo", text, { raw: formatWait(text) });
				}, SLOW_STEP_MS)
			: undefined;

		const launched = new Set<string>();
		/** Apps whose dependents may start. */
		const up = new Set<string>();
		/** Nothing to check and nothing waiting on them: on probation until the others settled. */
		const unchecked: string[] = [];
		const failures: AppFailure[] = [];

		/**
		 * Whether `work` brought `name` up. Its failure ends the phase, unless
		 * this run spares the others: then it is decided once they settled.
		 */
		const comesUp = async (name: string, work: () => Promise<void>) => {
			try {
				await work();
				return true;
			} catch (error) {
				if (!options.keepOthersOnFailure) throw error;
				failures.push(toAppFailure(name, error));
				return false;
			}
		};

		/** One app, from its spawn (a reused one needs none) to its dependents. */
		const bringUp = async (name: string, isReused: boolean): Promise<void> => {
			const isUp = await comesUp(name, async () => {
				if (!isReused) await spawnPreparedApp(name);

				const isWaitedOn = names.some((other) =>
					startable[other].startAfter?.includes(name),
				);
				// A non-essential app never holds the run up.
				if (!startable[name].essential) checkOnTheSide(name, false);
				else if (supervisor.spec(name).checked || isWaitedOn)
					await appReady(name);
				else unchecked.push(name);
			});
			if (!isUp) return;

			up.add(name);
			await launch();
		};

		const launchBatch = async (batch: readonly string[]): Promise<void> => {
			if (batch.length === 0) return;
			for (const name of batch) launched.add(name);

			const freshOwners = initialPortOwners;
			initialPortOwners = undefined;
			const reused = await prepareBatchPorts(batch, freshOwners);
			await Promise.all(batch.map((name) => bringUp(name, reused.has(name))));
		};

		/** Start every app nothing holds back any more and, in turn, what waits on it. */
		const launch = async (): Promise<void> => {
			const isHeldBack = (dependency: string) =>
				names.includes(dependency) && !up.has(dependency);
			const unblocked = names.filter(
				(name) =>
					!launched.has(name) && !startable[name].startAfter?.some(isHeldBack),
			);
			const batch = unblocked.filter(
				(name) => servicesAreReady || !startable[name].requiredServices?.length,
			);

			await Promise.all([
				launchBatch(batch),
				batch.length < unblocked.length && options.servicesReady?.then(launch),
			]);
		};

		try {
			await supervisor.race(launch());
			// Ready only now: a crash until here parks one like the checked apps.
			await supervisor.race(
				Promise.all(
					unchecked.map((name) => comesUp(name, () => appReady(name))),
				),
			);
			await supervisor.fail(failures);
		} catch (error) {
			// The run's end, or the first app that did not come up.
			if (error instanceof AppFailure) await supervisor.fail([error]);

			// Aborted here, so nothing more of the phase starts meanwhile.
			const ending = supervisor.signal.aborted
				? abortError(supervisor.signal)
				: error;
			supervisor.controller.abort(ending);
			throw ending;
		} finally {
			clearTimeout(slowWait);
			drift.abort();
		}

		supervisor.signal.throwIfAborted();
	}

	try {
		await startPhase(order.beforeBarrier);
		if (afterAppsTask?.beforeOtherApps) await afterApps?.wait();
		await startPhase(order.beforeTunnels);

		if (onAfterWave1) {
			await supervisor.race(onAfterWave1(supervisor.signal));
		}

		await startPhase(order.afterTunnels);

		supervisor.signal.throwIfAborted();

		if (options.servicesReady) {
			await supervisor.race(options.servicesReady);
		}

		await afterApps?.wait();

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
		} else {
			// Transfer ownership of the session resources into the background
			// closer so `stopDevServers()` awaits full teardown later.
			const handoff = sessionScope.move();
			const closing = (async () => {
				try {
					await supervisor.wait();
				} catch (error) {
					if (!isCancellation(error, options.signal)) console.error(error);
				} finally {
					await handoff.close({ ok: true });
				}
			})().catch((error) => console.error(error));
			supervisor.closeWith(closing);
		}
	} catch (error) {
		try {
			await sessionScope.close({ ok: false, error });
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

	// Nothing left to close once the session was handed off.
	await sessionScope.close();
	return pids;
}
