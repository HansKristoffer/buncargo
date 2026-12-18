import { anySignal, getErrorMessage, mapValues, startTimer } from "hanzio";
import type { ContainerRuntimeAdapter } from "../container-runtime";
import type { SkippedLeaseApp } from "../core/app-leases";
import {
	createBlockedEgressReporter,
	type EgressGuardProxy,
	guardsApp,
	guardsTask,
	startEgressGuardProxy,
} from "../core/egress-guard";
import { watchLinks } from "../core/link-watch";
import { appsToRestartForLinks, hasReactiveLinks } from "../core/links";
import type { PortOwnerSnapshot } from "../core/process";
import type {
	SessionControls,
	StartDevServersOptions,
} from "../core/process/dev-servers";
import { execAsync } from "../core/process/exec";
import type { CapturedValue } from "../core/process/output-capture";
import { selectReactiveTasks } from "../core/process/reactive-tasks";
import type { RunOutput } from "../core/process/run-output";
import { type BackgroundTask, KeyedSerializer, withScope } from "../core/scope";
import { loadAppSecrets } from "../core/secrets/index";
import { formatDone, formatStep, formatWarn } from "../core/style";
import type {
	AppReadyTools,
	DevServerPids,
	PortAllocationMode,
	ResolvedApp,
	ResolvedEgressGuardConfig,
	ResolvedLinkConfig,
	SeedOutcome,
	SeedRunOptions,
	TaskConfig,
} from "../types";
import { type LeasePolicy, libraryLeasePolicy } from "./app-leases";
import type { StartSelection } from "./context";
import type { DevRunClaimApi } from "./run-claim";
import { createSeedRuns, type SeedRuns, seedPrerequisites } from "./seed-runs";
import { startServerSession } from "./server-session";
import { assertAppWorkingDirectories } from "./servers";

/**
 * What preparation decided about the seed. `overlap`: `spawn()` runs it
 * beside the apps. `after-apps`: `spawn()` runs it once `apps` are ready
 * (blocking remaining apps unless `beforeOtherApps` is false). `ran`:
 * preparation ran it, with this outcome. `none`: the start leaves it out
 * (`seed: "skip"`, a mode that stops before it, or its prerequisites are not
 * selected), or `seed.check` said it is not needed.
 */
export type PreparedSeed =
	| { readonly kind: "overlap" }
	| {
			readonly kind: "after-apps";
			readonly apps: readonly string[];
			readonly beforeOtherApps: boolean;
			readonly force: boolean;
			/** False when `seed.requiredServices` is explicitly `[]`. */
			readonly requiresServices?: boolean;
	  }
	| { readonly kind: "ran"; readonly outcome: SeedOutcome }
	| { readonly kind: "none" };

/**
 * Containers, migrations and container hooks running in parallel with
 * service-free apps. Apps declaring `requiredServices`, seeds and `onReady`
 * wait on `promise`; early exit or teardown interrupts and drains it.
 */
export type BackgroundServices = BackgroundTask<void>;

/** What `prepare()` hands `claimApps()` and `spawn()`: the selection, and what it decided. */
export interface Prepared {
	readonly selection: StartSelection;
	/** The selection's apps, `requiredApps` expanded. */
	readonly apps: Record<string, ResolvedApp>;
	readonly hasServices: boolean;
	readonly productionBuild: boolean;
	readonly verbose: boolean;
	/** Whether this run starts the machine-wide watchdog. */
	readonly watchdog: boolean;
	readonly seed: PreparedSeed;
	readonly onPhase?: (name: string, durationMs: number) => void;
	/** Set when containers and migrations overlap service-free apps (`seed.beforeApps === false`). */
	readonly servicesReady?: BackgroundServices;
}

/** The apps a start is about to spawn, their leases taken and their rows published. */
interface Claimed {
	readonly prepared: Prepared;
	readonly apps: Record<string, ResolvedApp>;
	/**
	 * Apps already running in another terminal that this run reuses, as its
	 * entry lists them: every later claim lists them again.
	 */
	readonly reused: Record<string, ResolvedApp>;
	readonly attached?: string;
	/** `essential: false` apps left out: another run holds their lease. */
	readonly skipped: readonly SkippedLeaseApp[];
}

interface ClaimAppsOptions {
	/** The apps to spawn. Default: every prepared app. */
	apps?: Record<string, ResolvedApp>;
	/** Apps another process runs, which this run uses. */
	reused?: Record<string, ResolvedApp>;
	/** Override the run's recorded service names (e.g. after a late service start). */
	serviceNames?: readonly string[];
	attached?: string;
	/** Default: {@link libraryLeasePolicy}. */
	leasePolicy?: LeasePolicy;
	signal?: AbortSignal;
}

/** What `spawn()` passes on to the supervisor; the rest it owns. */
type SpawnOptions = Omit<
	StartDevServersOptions,
	| "onCapture"
	| "afterAppsTask"
	| "seedSettled"
	| "servicesReady"
	| "verbose"
	| "productionBuild"
	| "projectName"
	| "runtime"
	| "skipContainers"
	| "onPhase"
	| "unsetEnv"
> & {
	onCapture?: (app: string, captured: CapturedValue) => void | Promise<void>;
	/** Keep a session with no app to spawn open, for tunnels or sharing. */
	stayOpen?: (signal: AbortSignal) => Promise<void>;
	/** Work beside the seed before the apps spawn. */
	prepare?: (signal: AbortSignal) => Promise<void>;
	/** The apps and an overlapping seed are all ready. */
	onSeedReady?: () => void;
	/**
	 * Once startup has settled: how to start apps the run left out (the TUI's
	 * `r` on one, `buncargo restart`). Never asked before then.
	 */
	onLateStart?: (start: LateStart) => void;
	/**
	 * Apps whose restart reruns the seed once they are ready again
	 * (`reseedingApps`). `buncargo dev` only: a library `start()` passes none,
	 * though an app going down under its running seed reruns it there too.
	 */
	reseedAfterRestart?: readonly string[];
	/** Asks whether a restart reruns the seed, for what `restart` answers. */
	onSeedRuns?: (runs: Pick<SeedRuns, "rerunsAfterRestart">) => void;
};

/**
 * Start apps a running session left out: their leases (by `leasePolicy`,
 * which is never asked at a terminal here) and rows first, then the apps,
 * which spawn in the background. Resolves with the apps it took on, or the
 * lease that refused them, in which case it took on none.
 */
export type LateStart = (
	apps: Record<string, ResolvedApp>,
	options: {
		leasePolicy: LeasePolicy;
		signal?: AbortSignal;
		initialPortOwners?: PortOwnerSnapshot;
		serviceNames?: readonly string[];
		runBeforeServers?: boolean;
	},
) => Promise<
	| { status: "started"; apps: readonly string[] }
	| { status: "refused"; skipped: SkippedLeaseApp }
>;

/** What the app phases read from their environment. */
export interface AppPipelineDeps {
	readonly root: string;
	readonly ports: Readonly<Record<string, number>>;
	readonly portMode?: () => PortAllocationMode;
	readonly projectName: string;
	readonly unsetEnv: readonly string[] | undefined;
	readonly egressGuard: ResolvedEgressGuardConfig | undefined;
	readonly linksConfig?: Readonly<Record<string, ResolvedLinkConfig>>;
	/** Full configured apps map so reactive tasks can resolve `task.app`'s `cwd` even when reused. */
	readonly allApps?: Readonly<Record<string, Pick<ResolvedApp, "cwd">>>;
	/** `seed.command`, recorded on the run's entry while the seed runs. */
	readonly seedCommand: string | undefined;
	readonly tasks?: Readonly<Record<string, TaskConfig>>;
	readonly hasGeneratedFiles?: boolean;
	readonly hasActiveEgressProxy?: () => boolean;
	/** The run's active egress proxy, which learns `allowHostsOf` hosts per process. */
	readonly egressProxy?: () => EgressGuardProxy | undefined;
	setEgressProxy(proxy: EgressGuardProxy | undefined): Promise<void>;
	/** The Node guarded processes run on, learned before they spawn (see `DevEnvVarsApi`). */
	primeGuardedNodeVersion(): Promise<void>;
	runtime(): ContainerRuntimeAdapter;
	appEnv(name: string, production: boolean): Record<string, string>;
	/** Build full env (active profile, live URLs, resolved secrets) for one reactive task run. */
	buildTaskEnv?(
		task: TaskConfig,
		production: boolean,
		signal: AbortSignal,
	): Promise<Record<string, string>>;
	/** `beforeServers`/`afterServers`/`afterServersStop`, told the prepared selection. Returns whether a hook ran. */
	runHook(
		phase: "before" | "after" | "afterStop",
		signal?: AbortSignal,
	): Promise<boolean>;
	/** Integration per-app setup run right before an app spawns (first start or respawn). */
	beforeApp?(
		name: string,
		signal?: AbortSignal,
		options?: { readonly respawn?: boolean },
	): Promise<void>;
	/** Integration post-readiness hook for one app, before downstream waves proceed. */
	onAppReady?(
		name: string,
		signal: AbortSignal | undefined,
		watch: boolean,
		tools: AppReadyTools,
	): Promise<void>;
	waitForHealth(
		apps: Record<string, ResolvedApp>,
		production: boolean,
		signal?: AbortSignal,
	): Promise<void>;
	recordCapture(
		app: string,
		captured: CapturedValue,
	): Promise<readonly string[]>;
	/** The paths whose content changed. */
	renderGeneratedFiles(): string[];
	runSeed(options: SeedRunOptions): Promise<SeedOutcome>;
	readonly claim: Pick<
		DevRunClaimApi,
		"claimApps" | "appEvents" | "abandonApps" | "flushPatches" | "recordSeed"
	>;
	/** Not awaited; says its own failure. */
	ensureWatchdog(): void;
	/** The pids this environment's `stop()` stops. */
	readonly ownedServerPids: Record<string, number>;
}

export interface AppPipeline {
	claimApps(prepared: Prepared, options?: ClaimAppsOptions): Promise<Claimed>;
	spawn(claimed: Claimed, options?: SpawnOptions): Promise<DevServerPids>;
	/**
	 * Claim, open the output (`open` may refuse the claim by throwing) and
	 * spawn, for a session that returns once the apps are ready and a
	 * `seed.afterApps` seed has run: `dev --seed` and `ci --apps`. The apps
	 * keep running.
	 */
	seedWithPrerequisites(
		prepared: Prepared,
		options: ClaimAppsOptions &
			Pick<SpawnOptions, "reactiveTasks" | "onAppPhase"> & {
				open(claimed: Claimed): RunOutput | Promise<RunOutput>;
			},
	): Promise<DevServerPids>;
}

/**
 * The phases after preparation, shared by `start()`, `startServers()` and
 * `buncargo dev`: leases and app rows (`claimApps`), then the apps, their
 * hooks, health, captures, the overlapping seed and the app-only watchdog
 * (`spawn`). Callers add only what they show and how they ask.
 */
export function createAppPipeline(deps: AppPipelineDeps): AppPipeline {
	async function claimApps(
		prepared: Prepared,
		options: ClaimAppsOptions = {},
	): Promise<Claimed> {
		const apps = options.apps ?? prepared.apps;
		options.signal?.throwIfAborted();
		assertAppWorkingDirectories(apps, deps.root, prepared.productionBuild);

		const claimed = await deps.claim.claimApps(apps, {
			policy: options.leasePolicy ?? libraryLeasePolicy,
			serviceNames:
				options.serviceNames ??
				(prepared.hasServices ? prepared.selection.requiredServiceKeys : []),
			reused: options.reused,
			attached: options.attached,
			production: prepared.productionBuild,
			seedPlanned:
				prepared.seed.kind === "overlap" || prepared.seed.kind === "after-apps",
			signal: options.signal,
		});

		return {
			prepared,
			apps: claimed.apps,
			reused: options.reused ?? {},
			attached: options.attached,
			skipped: claimed.skipped,
		};
	}

	async function spawn(
		claimed: Claimed,
		options: SpawnOptions = {},
	): Promise<DevServerPids> {
		const { prepared, apps } = claimed;
		const { productionBuild, onPhase } = prepared;
		const { output } = options;

		// A run's output (the CLI's stream or TUI, and its logs) is where the
		// session says what it does: spawns, reuse, the seed's lines. It shows
		// them whatever `verbose` says, which is about the terminal.
		const verbose = output !== undefined || prepared.verbose;

		const runSeedCommand = (signal: AbortSignal, force: boolean) => {
			const elapsed = startTimer();
			return deps
				.runSeed({
					productionBuild,
					signal,
					verbose,
					force,
					// Through the run's output when it has one, so stream mode and
					// the TUI both show it and write it to the run's `seed.log`.
					...(output
						? { onOutputLine: (line: string) => output.line("seed", line) }
						: { prefixOutput: true }),
				})
				.finally(() => onPhase?.("seed", elapsed()));
		};
		// Ends with the session: a rerun asked for after it never starts.
		const session = new AbortController();
		const seedRuns =
			deps.seedCommand === undefined
				? undefined
				: createSeedRuns({
						command: deps.seedCommand,
						run: runSeedCommand,
						record: (seed) => deps.claim.recordSeed(seed),
						reseeding: new Set(options.reseedAfterRestart),
						needs: new Set(seedPrerequisites(prepared.seed, prepared.apps)),
						signal: anySignal(options.signal, session.signal),
						announce: (text, level) => {
							const raw = level ? formatWarn(text) : formatStep(text);
							if (output) output.announce("seed", text, { raw, level });
							else if (verbose) console.log(raw);
						},
					});
		if (seedRuns) options.onSeedRuns?.(seedRuns);
		const runSeed = (signal: AbortSignal, force = false) =>
			seedRuns ? seedRuns.run(signal, force) : runSeedCommand(signal, force);
		const afterAppsSeed =
			prepared.seed.kind === "after-apps" ? prepared.seed : undefined;
		const selectedAppSet = new Set([
			...Object.entries(apps)
				.filter(([, app]) => app.devCommand !== false)
				.map(([name]) => name),
			...Object.keys(claimed.reused),
		]);
		const selectedServiceSet = new Set(prepared.selection.requiredServiceKeys);
		const reactiveTaskMap = selectReactiveTasks(
			deps.tasks,
			selectedAppSet,
			selectedServiceSet,
		);
		const buildTaskEnv = deps.buildTaskEnv;
		const reactiveTasks =
			options.reactiveTasks === false
				? false
				: (options.reactiveTasks ??
					(Object.keys(reactiveTaskMap).length > 0 && buildTaskEnv
						? {
								tasks: reactiveTaskMap,
								apps: deps.allApps ?? apps,
								buildEnv: (task: TaskConfig, taskSignal: AbortSignal) =>
									buildTaskEnv(task, productionBuild, taskSignal),
								initialReadyApps: Object.keys(claimed.reused),
							}
						: undefined));

		const announceEgress = (text: string) => {
			if (output) {
				output.announce("egress", text, {
					raw: formatWarn(text),
					level: "warn",
				});
			} else if (verbose) {
				console.warn(formatWarn(text));
			}
		};

		let startedProxy = false;
		const guard = deps.egressGuard;
		/** Start the egress proxy once; `spawnScope` closes it on failure or supervised exit. */
		const ensureEgressProxy = async (
			guarded: readonly string[],
			tasks: readonly TaskConfig[],
		) => {
			const needsEgressProxy =
				guard?.enabled === true &&
				!deps.hasActiveEgressProxy?.() &&
				(guarded.some((name) => guardsApp(guard, name)) ||
					tasks.some((task) => guardsTask(guard, task)));
			if (!needsEgressProxy || !guard) return;

			const reporter = createBlockedEgressReporter(announceEgress);
			const [proxy] = await Promise.all([
				startEgressGuardProxy({
					allow: guard.allow,
					mode: guard.mode,
					onBlocked: reporter.report,
					onClose: reporter.flush,
					allowHostsOf: guard.allowHostsOf,
					onEnvWarning: announceEgress,
				}),
				deps.primeGuardedNodeVersion(),
			]);
			startedProxy = true;
			await deps.setEgressProxy(proxy);
		};

		/** See {@link LateStart}. */
		const startLate =
			(controls: SessionControls, session: AbortSignal): LateStart =>
			(more, lateOptions) =>
				withScope(async (lateScope) => {
					// Never once the session is ending: its entry is being released,
					// and a claim now would publish it again.
					session.throwIfAborted();
					const signal = anySignal(lateOptions.signal, session);
					const { leasePolicy } = lateOptions;
					const late = await claimApps(prepared, {
						apps: more,
						reused: claimed.reused,
						serviceNames: lateOptions.serviceNames,
						attached: claimed.attached,
						leasePolicy,
						signal,
					});
					// Its leases back, and its rows off the entry: disarmed once the
					// session takes ownership below, or `wait` and `ls` read them as
					// starting for good.
					lateScope.defer(async () => {
						await deps.claim.abandonApps(late.apps);
						if (session.aborted) return;
						await claimApps(prepared, {
							apps: {},
							reused: claimed.reused,
							attached: claimed.attached,
							leasePolicy,
						}).catch(() => {});
					});

					const [skipped] = late.skipped;
					if (skipped) return { status: "refused", skipped };

					await ensureEgressProxy(Object.keys(late.apps), []);
					if (lateOptions.runBeforeServers) {
						await deps.runHook("before", signal);
					}
					const started = await controls.start(late.apps, {
						initialPortOwners: lateOptions.initialPortOwners,
					});
					// The link watcher, if startup armed it, restarts the apps it finds here.
					Object.assign(apps, late.apps);
					// Session now owns the late apps and their leases.
					lateScope.move();
					return { status: "started", apps: started };
				});

		// Each guarded app's final env, its secrets in: its `allowHostsOf`
		// hosts, and keys of clients the guard cannot see.
		const learnEgressHosts = (
			name: string,
			env: Readonly<Record<string, string>>,
		) => {
			if (!guard || !guardsApp(guard, name)) return;
			deps.egressProxy?.()?.learnEnv(name, { ...process.env, ...env });
		};

		return withScope(
			async (spawnScope) => {
				// A supervised session has ended: a seed rerun still running stops.
				if (options.waitForExit) {
					spawnScope.defer(async () => {
						session.abort();
						await seedRuns?.idle();
					});
				}
				spawnScope.onFailure(() => deps.claim.abandonApps(apps));
				// A supervised session (`buncargo dev`) owns any proxy started initially
				// or by a late-started app for its duration; a handed-off library
				// `start()` closes it in `env.stop()`, rolling back only on failure.
				spawnScope.defer((exit) => {
					if (startedProxy && (!exit.ok || options.waitForExit)) {
						return deps.setEgressProxy(undefined);
					}
				});
				// Before the apps it guards spawn: they read its address from their env.
				await ensureEgressProxy(
					Object.keys(apps),
					Object.values(reactiveTaskMap),
				);

				const pids = await startServerSession(
					{
						root: deps.root,
						ports: deps.ports,
						portMode: deps.portMode?.(),
						// Restarts rebuild env so captures and public URLs are current.
						appEnv: (name) => deps.appEnv(name, productionBuild),
						runHook: deps.runHook,
						beforeApp: deps.beforeApp,
						onAppReady: deps.onAppReady,
						// One app at a time, quietly: the spawner reports readiness.
						waitForHealth: (app, signal) =>
							deps.waitForHealth(app, productionBuild, signal),
						recordCapture: deps.recordCapture,
						afterWave: () => {
							for (const path of deps.renderGeneratedFiles()) {
								if (verbose) console.log(formatDone(`Updated ${path}`));
							}
						},
						prepare: async (signal) => {
							if (productionBuild) await buildForProduction(apps, signal);
							await options.prepare?.(signal);
						},
						onSeedReady: options.onSeedReady,
					},
					apps,
					{
						...options,
						verbose,
						productionBuild,
						projectName: deps.projectName,
						runtime: prepared.hasServices ? deps.runtime() : undefined,
						skipContainers: !prepared.hasServices,
						unsetEnv: deps.unsetEnv,
						onPhase,
						servicesReady: prepared.servicesReady,
						seed: prepared.seed.kind === "overlap" ? runSeed : undefined,
						afterAppsSeed: afterAppsSeed
							? {
									apps: afterAppsSeed.apps,
									beforeOtherApps: afterAppsSeed.beforeOtherApps,
									requiresServices: afterAppsSeed.requiresServices,
									run: (signal) => runSeed(signal, afterAppsSeed.force),
								}
							: undefined,
						reactiveTasks,
						onAppEnv: learnEgressHosts,
						deferPublicUrlApps: options.deferPublicUrlApps ?? false,
						onAppPhase: (name, life, previous) => {
							if (life.pid !== undefined) deps.ownedServerPids[name] = life.pid;
							seedRuns?.onAppPhase(
								name,
								life.phase,
								previous.phase,
								life.phase === "down" && life.end?.verdict === "failed",
							);
							deps.claim.appEvents.onAppPhase?.(name, life, previous);
							return options.onAppPhase?.(name, life, previous);
						},
						onMilestone: (name, pid, milestone) => {
							deps.claim.appEvents.onMilestone?.(name, pid, milestone);
							options.onMilestone?.(name, pid, milestone);
						},
						onReadyWatch: (controls, watchSignal) => {
							// Every app of the start has its env: a key none resolved is said now.
							deps.egressProxy?.()?.settleEnvs();
							// The supervisor's: aborted as the run starts stopping its
							// apps, so a seed rerun never outlives them.
							watchSignal.addEventListener("abort", () => session.abort(), {
								once: true,
							});
							options.onReadyWatch?.(controls, watchSignal);
							options.onLateStart?.(startLate(controls, watchSignal));
							const linksConfig = deps.linksConfig;
							if (!linksConfig) return;
							const activeLinks = Object.values(linksConfig).some(
								(spec) => !spec.disabled,
							);
							if (!activeLinks) return;
							const shouldWatch =
								hasReactiveLinks(apps, linksConfig) ||
								deps.hasGeneratedFiles === true;
							if (!shouldWatch) return;

							const linkQueue = new KeyedSerializer();
							watchLinks({
								root: deps.root,
								linksConfig,
								signal: watchSignal,
								onChange: (changedAliases) => {
									void linkQueue
										.run("links", async () => {
											if (watchSignal.aborted) return;
											for (const path of deps.renderGeneratedFiles()) {
												if (verbose) {
													controls.announce("buncargo", `Updated ${path}`);
												}
											}

											const ownedNames = new Set(controls.ownedApps());
											const ownedApps = Object.fromEntries(
												Object.entries(apps).filter(([name]) =>
													ownedNames.has(name),
												),
											);
											const toRestart = appsToRestartForLinks(
												ownedApps,
												linksConfig,
												changedAliases,
											);
											for (const item of toRestart) {
												if (watchSignal.aborted) return;
												const label = item.links.join(", ");
												await controls.restart(
													item.app,
													`link "${label}" changed`,
												);
											}
										})
										.catch((error: unknown) => {
											if (watchSignal.aborted) return;
											const message = getErrorMessage(error);
											console.warn(
												formatWarn(`Reactive link reload failed: ${message}`),
											);
										});
								},
							});
						},
						onReady: async (signal) => {
							// A run without containers is in the registry for its apps,
							// and the watchdog is what lists live runs to BuncargoBar on
							// the tailnet. Once they are up, so startup pays nothing.
							if (!prepared.hasServices && prepared.watchdog) {
								deps.ensureWatchdog();
							}
							await options.onReady?.(signal);
						},
					},
				);
				Object.assign(deps.ownedServerPids, pids);
				// Ensure queued `ready` patches reach `runs.json` before `start()` resolves,
				// so a dependent script or linked checkout immediately observes ready apps.
				await deps.claim.flushPatches();

				return pids;
			},
			{ signal: options.signal },
		);

		/**
		 * The spawn path gets its secrets inside `startDevServers`; a production
		 * build is the other process that needs them, and it runs before that.
		 * Both share one fetch per scope through the module's cache.
		 */
		async function buildForProduction(
			apps: Record<string, ResolvedApp>,
			signal: AbortSignal,
		): Promise<void> {
			const secrets = await loadAppSecrets(apps, {
				signal,
				onWait: (ms) => onPhase?.("secrets", ms),
			});
			const buildEnv = mapValues(apps, (_app, name) => {
				const env = {
					...secrets[name],
					...deps.appEnv(name, true),
				};
				learnEgressHosts(name, env);
				return env;
			});
			for (const [name, app] of Object.entries(apps)) {
				signal.throwIfAborted();
				if (!app.buildCommand) continue;

				if (verbose) console.log(`🔨 Building ${name}...`);
				await execAsync(app.buildCommand, deps.root, buildEnv[name], {
					cwd: app.cwd,
					verbose,
					signal,
					timeoutMs: 600_000,
					unsetEnv: deps.unsetEnv,
				});
			}
			if (verbose) console.log("✓ Build complete");
		}
	}

	async function seedWithPrerequisites(
		prepared: Prepared,
		{
			open,
			reactiveTasks,
			onAppPhase,
			...claim
		}: Parameters<AppPipeline["seedWithPrerequisites"]>[1],
	): Promise<DevServerPids> {
		const claimed = await claimApps(prepared, claim);
		const output = await open(claimed);
		return spawn(claimed, {
			signal: claim.signal,
			output,
			waitForExit: false,
			keepOthersOnFailure: false,
			watch: false,
			reactiveTasks,
			onAppPhase,
		});
	}

	return { claimApps, spawn, seedWithPrerequisites };
}
