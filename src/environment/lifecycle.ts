import { join, relative } from "node:path";
import { anySignal, getErrorMessage, startTimer } from "hanzio";
import {
	ensureServicesRunning,
	projectServiceStates,
	replaceStaleStacksOn,
	withProjectLifecycleLock,
} from "../container-runtime";
import {
	abortError,
	registerAbortCleanup,
	withDeadline,
} from "../core/deadline";
import { withdrawHostRoutes } from "../core/hosts";
import { linkStartupIssues, resolveLiveLinksAsync } from "../core/links";
import { describeNodeInstall } from "../core/node-installs";
import { toPortMap, toUrlMap } from "../core/ports";
import { stopDevServers } from "../core/process/dev-servers";
import { cliName, isCI } from "../core/runtime-flags";
import { formatDone, formatStep, formatWarn, plural } from "../core/style";
import { resolveComposeServiceNames, startableApps } from "../planning";
import { resolvePrismaConfig } from "../prisma/config";
import {
	appliedMigrationCount,
	missingAppliedMigrations,
} from "../prisma/migrations-applied";
import { generatePrismaClient, prismaClientStale } from "../prisma/schema-hash";
import type {
	DevServerPids,
	MigrationConfig,
	ResolvedApp,
	ResolvedService,
	SeedOutcome,
	SeedRunOptions,
	ServicesStarted,
	StartOptions,
	StopOptions,
	WithServicesOptions,
} from "../types";
import { recordTeardown } from "./container-loss";
import type { DevEnvContext } from "./context";
import { syncEnvFiles } from "./env-file";
import type { DevEnvVarsApi } from "./env-vars";
import {
	type GeneratedFilesContext,
	renderGeneratedFiles,
} from "./generated-files";
import type { LifecycleCoordinator } from "./lifecycle-coordinator";
import { runMigrationsSequentially } from "./migrations";
import type {
	AppPipeline,
	BackgroundServices,
	Prepared,
	PreparedSeed,
} from "./pipeline";
import {
	type PreparationPlan,
	planPreparation,
	seedSkippedLine,
} from "./plan-preparation";
import { preflightStartSecrets } from "./prefetch-secrets";
import type { DevRunClaimApi } from "./run-claim";
import { readRunsKeepingServices } from "./run-keep";
import { assertSeedSucceeded } from "./seed-startup";
import { runSeedIfNeeded, type SeedContext } from "./seeding";
import { assertAppWorkingDirectories } from "./servers";
import type { ServiceWatchApi } from "./service-watch";
import {
	composeServicesOf,
	configuredStacks,
	stacksForServices,
} from "./stacks";

/** How long one preparation step, hook or stack `up` may run before it is cut off. */
const STEP_TIMEOUT_MS = 600_000;

/** `start()`'s options, plus what only `buncargo dev` and the commands set. */
export interface PrepareOptions extends StartOptions {
	/** Print the environment banner once the run is claimed. Default: false. */
	banner?: boolean;
	/**
	 * Enforce configured `links` during `prepare()`. Default: `true`.
	 * `buncargo dev` checks links ahead of side-effecting steps (hosts, ports,
	 * stale-stack replacement) and passes `false` here; DB-only `buncargo ci`
	 * skips required dev links.
	 */
	checkLinks?: boolean;
}

export interface DevLifecycleApi {
	start(options?: StartOptions): Promise<DevServerPids | null>;
	/**
	 * Containers, dotenv, generated files, migrations, generation and the
	 * seed for a selection, the run claimed before the first container.
	 * What `start()` does before it spawns; `buncargo dev` spawns itself.
	 */
	prepare(options?: PrepareOptions): Promise<Prepared>;
	/**
	 * The Infisical session `prepare()` with these options needs, checked
	 * now: `buncargo dev` fires it before its checks and named hosts, and
	 * `prepare()` then reuses the token.
	 */
	secretsSession(options: PrepareOptions): Promise<void>;
	/** Tear down containers started during an incomplete boot (preserving volumes and other live runs). */
	teardownFailedBoot(): Promise<void>;
	stop(options?: StopOptions): Promise<void>;
	withServices<T>(
		services: readonly string[],
		options: WithServicesOptions,
		command: (started: ServicesStarted) => Promise<T>,
	): Promise<T>;
	isRunning(): Promise<boolean>;
	runSeed(options?: SeedRunOptions): Promise<SeedOutcome>;
	/** Whether a `withServices` command is running with this service up. */
	readied(service: string): boolean;
	/** Start the machine-wide watchdog, not awaited; a failure is said once. */
	ensureWatchdog(): void;
}

/** What starting and stopping read of the environment. */
export type LifecycleContext = Pick<
	DevEnvContext,
	| "config"
	| "services"
	| "runtime"
	| "getStartPlan"
	| "prepareStartAsync"
	| "captureThrowawayClaim"
	| "composeFile"
	| "composeModel"
	| "ensureComposeFile"
	| "logInfo"
	| "onSecretsWait"
	| "ownedServerPids"
	| "closeEgressProxy"
	| "output"
	| "assignedPortTargets"
	| "adoptAssignedPorts"
	| "projectNode"
> &
	SeedContext &
	GeneratedFilesContext;

export function createLifecycleApi(
	ctx: LifecycleContext,
	envVars: DevEnvVarsApi,
	runClaim: DevRunClaimApi,
	coordinator: LifecycleCoordinator,
	serviceWatch: ServiceWatchApi,
	appPipeline: AppPipeline,
): DevLifecycleApi {
	const { config, services, ports } = ctx;

	/** What the latest preparation planned, for `runSeed` and the hooks. */
	let latest: { plan: PreparationPlan; prepared: Prepared } | undefined;
	/**
	 * What this environment's starts have brought up since its last teardown,
	 * whatever the latest one selected. `unknown` until a start gets that far:
	 * a stop then means the whole environment (`dev --down`). `none`: only
	 * starts that selected no service, whose stop leaves the containers to
	 * the run using them. `services`: a start claimed the run for containers,
	 * which stop tears down.
	 */
	let broughtUp: "unknown" | "none" | "services" = "unknown";
	/**
	 * The stacks those starts brought up. A stack has no state to ask its CLI
	 * for, so this is what `isRunning` knows of it.
	 */
	const stacksUp = new Set<string>();
	/** The services of the `withServices` commands running now, each started and waited for. */
	const commandServices = new Map<string, number>();
	/** Background containers + migrations overlapping service-free apps, if active. */
	let pendingBackgroundServices: BackgroundServices | undefined;
	/** True once `ensureSubset` has started containers during the active boot. */
	let containersStartedInCurrentBoot = false;

	let watchdogFailureSaid = false;
	/**
	 * Not awaited: confirming the watchdog came up is no reason to delay a
	 * start. A failure is said once, where the run's service changes are (the
	 * run's log in the CLI): without the watchdog nothing removes a crashed
	 * run's containers until a `ls` or `doctor` sweeps.
	 */
	function ensureWatchdog(): void {
		void runClaim.ensureWatchdog().catch((error: unknown) => {
			if (watchdogFailureSaid) return;
			watchdogFailureSaid = true;
			const reason = getErrorMessage(error);
			serviceWatch.notify(
				`The watchdog did not start (${reason}). Ended runs' containers stay until \`${cliName()} ls\` or \`${cliName()} doctor\` sweeps; the next start tries again.`,
				true,
			);
		});
	}

	function appOnlyRun(): boolean {
		return broughtUp === "none" || Object.keys(services).length === 0;
	}

	function hookContext(signal?: AbortSignal) {
		return envVars.getHookContext(signal, latest?.prepared.selection);
	}

	async function runPrepareSteps(
		plan: PreparationPlan,
		options: {
			verbose: boolean;
			production: boolean;
			schema: "migrate" | "push";
			generate: boolean;
			signal?: AbortSignal;
			onPhase?: (name: string, ms: number) => void;
			background?: boolean;
		},
	): Promise<void> {
		const { verbose, signal, onPhase, background = false } = options;
		const execute: typeof envVars.exec = (cmd, execOptions) =>
			envVars.exec(
				cmd,
				{
					...execOptions,
					...(background
						? {
								verbose,
								onOutputLine: (line) => ctx.output.commandLine?.(line),
							}
						: {}),
					signal,
					timeoutMs: execOptions?.timeoutMs ?? STEP_TIMEOUT_MS,
				},
				options.production,
			);

		const beforeMigrations = config.hooks?.beforeMigrations;
		if (beforeMigrations && plan.beforeMigrations) {
			await withDeadline(
				(hookSignal) => beforeMigrations(hookContext(hookSignal)),
				STEP_TIMEOUT_MS,
				signal,
			);
		}

		const { migrations } = plan;
		if (migrations.length > 0) {
			if (verbose) {
				ctx.output.log(formatStep("📦 Running migrations..."));
			}

			const elapsed = startTimer();
			try {
				await runMigrationsSequentially(
					migrations,
					execute,
					async (migration) => {
						const check = migration.check;
						if (check) {
							const needed = await withDeadline(
								async (hookSignal) => check(hookContext(hookSignal)),
								STEP_TIMEOUT_MS,
								signal,
							);
							if (!needed) {
								if (verbose) {
									ctx.output.log(
										formatDone(`Migration "${migration.name}" up to date`),
									);
								}
								return true;
							}
							return false;
						}
						return (
							options.schema === "migrate" &&
							migration.name === "prisma" &&
							(await prismaUpToDate(verbose, signal))
						);
					},
					background ? (line) => ctx.output.log(line) : undefined,
				);
			} catch (error) {
				await explainSquashedChain(migrations, signal);
				throw error;
			} finally {
				onPhase?.("migrations", elapsed());
			}

			if (verbose) {
				ctx.output.log(formatDone("Migrations complete"));
			}
		}

		const generateCheck = config.prisma?.generateCheck;

		const generateNeeded = async (cwd: string, schema: string) => {
			if (!generateCheck) return true;
			if (generateCheck === "schema-hash") {
				return prismaClientStale(ctx.root, cwd, schema);
			}

			return withDeadline(
				async (hookSignal) => generateCheck(hookContext(hookSignal)),
				STEP_TIMEOUT_MS,
				signal,
			);
		};

		const resolvedPrisma = config.prisma?.generate
			? resolvePrismaConfig(config.prisma)
			: undefined;

		if (
			options.generate &&
			plan.prismaSelected &&
			config.prisma?.generate &&
			resolvedPrisma &&
			(await generateNeeded(resolvedPrisma.cwd, resolvedPrisma.schema))
		) {
			if (verbose) {
				ctx.output.log(formatStep("📦 Generating Prisma client..."));
			}

			const elapsed = startTimer();
			try {
				const command = config.prisma.generate;
				const { cwd, schema } = resolvedPrisma;
				await generatePrismaClient(ctx.root, cwd, schema, () =>
					execute(command, {
						cwd,
						verbose,
						onOutputLine: ctx.output.commandLine,
					}),
				);
			} finally {
				onPhase?.("generation", elapsed());
			}

			if (verbose) {
				ctx.output.log(formatDone("Prisma generate complete"));
			}
		}
	}

	/**
	 * Whether every local migration is already applied to our own database, so
	 * `migrate deploy` has nothing to do. An overlay may target a different
	 * database; never skip that deploy based on the state of our local service.
	 */
	async function prismaUpToDate(
		verbose: boolean,
		signal?: AbortSignal,
	): Promise<boolean> {
		if (!config.prisma) return false;

		const { service: serviceKey, urlEnvVar } = resolvePrismaConfig(
			config.prisma,
		);
		const service = services[serviceKey];
		const url = toUrlMap(ctx.loopbackUrls)[serviceKey];
		const computed: Record<string, string> = envVars.buildEnvVars();
		if (!service || computed[urlEnvVar] !== url) return false;

		const count = await appliedMigrationCount({
			root: ctx.root,
			prisma: config.prisma,
			service,
			url,
			signal,
		});
		if (count === undefined) return false;

		if (verbose) ctx.output.log(formatDone(`Migrations up to date (${count})`));
		return true;
	}

	/**
	 * After a failed deploy only, so a healthy start pays nothing: a database
	 * that applied migrations this checkout no longer has fails `migrate
	 * deploy` with a message that does not say so.
	 */
	async function explainSquashedChain(
		migrations: readonly MigrationConfig[],
		signal?: AbortSignal,
	): Promise<void> {
		if (signal?.aborted || !config.prisma) return;
		if (!migrations.some((migration) => migration.name === "prisma")) return;

		const prisma = resolvePrismaConfig(config.prisma);
		const url = toUrlMap(ctx.loopbackUrls)[prisma.service];
		if (!url) return;

		const missing = await missingAppliedMigrations(
			url,
			join(ctx.root, prisma.cwd, prisma.migrations),
		);
		if (!missing?.length) return;

		const migrationCount = plural(missing.length, "migration");
		const bin = cliName();
		const resetCommand =
			bin === "buncargo"
				? "bunx buncargo dev --reset --yes"
				: `${bin} dev --reset --yes`;
		console.error(
			formatWarn(
				`The database applied ${migrationCount} this checkout no longer has (${missing.join(", ")}): the chain was squashed or rewritten. Only recreating the database gets past it, and that drops its data: ${resetCommand}. Ask before running it.`,
			),
		);
	}

	function runSeed(options: SeedRunOptions = {}): Promise<SeedOutcome> {
		if (latest && !latest.plan.seedSelected && !options.force) {
			return Promise.resolve({ status: "not-needed" });
		}

		return runSeedIfNeeded(ctx, envVars, options, latest?.prepared.selection);
	}

	async function syncConfiguredEnvFile(verbose: boolean): Promise<void> {
		const results = await syncEnvFiles({
			root: ctx.root,
			envFile: config.options?.envFile,
			projectName: ctx.projectName,
			services,
			ports: toPortMap(ports),
			loopbackUrls: toUrlMap(ctx.loopbackUrls),
		});
		if (!verbose) return;

		for (const result of results) {
			if (result.absent) {
				ctx.output.log(
					formatWarn(`No ${relative(ctx.root, result.path)} to sync; skipped`),
				);
				continue;
			}

			if (result.created || result.changed.length > 0) {
				const valueCount = plural(result.changed.length, "value");
				const what = result.created ? "Created" : `Synced ${valueCount} in`;
				ctx.output.log(
					formatDone(`${what} ${relative(ctx.root, result.path)}`),
				);
			}
		}
	}

	function start(
		startOptions: StartOptions = {},
	): Promise<DevServerPids | null> {
		return coordinator.start(
			async (signal) => {
				const options = {
					...startOptions,
					signal: anySignal(signal, startOptions.signal),
				};

				const prepared = await prepareEnvironment({
					...options,
					banner: options.verbose ?? config.options?.verbose ?? true,
				});

				const spawns =
					(options.startServers ?? true) &&
					(options.prepare ?? "all") === "all" &&
					Object.keys(prepared.apps).length > 0;
				if (!spawns) {
					if (prepared.servicesReady) {
						await prepared.servicesReady.promise;
					}
					await runClaim.flushPatches();
					return null;
				}

				let handedToSpawn = false;
				try {
					const claimed = await appPipeline.claimApps(prepared, {
						signal: options.signal,
					});
					handedToSpawn = true;
					const pids = await appPipeline.spawn(claimed, {
						signal: options.signal,
						onSeedReady: () => {
							if (prepared.verbose) {
								ctx.output.log(formatDone("All servers ready"));
							}
						},
					});

					containersStartedInCurrentBoot = false;
					if (prepared.verbose) ctx.output.log(formatDone("Environment ready"));
					return pids;
				} catch (error) {
					if (!handedToSpawn && prepared.servicesReady) {
						prepared.servicesReady.cancel(error);
						await prepared.servicesReady.settled();
					}
					await teardownFailedBoot();
					throw error;
				}
			},
			startOptions.signal,
			(pids) => pids !== null && Object.keys(pids).length > 0,
		);
	}

	/**
	 * Tear down containers started during a boot that failed before becoming
	 * ready, without touching volumes or another live run's containers.
	 */
	async function teardownFailedBoot(): Promise<void> {
		if (!containersStartedInCurrentBoot) return;
		containersStartedInCurrentBoot = false;
		const hasCompose = Object.keys(composeServicesOf(services)).length > 0;
		const stacks = configuredStacks(config).filter(({ name }) =>
			stacksUp.has(name),
		);
		if (!hasCompose && stacks.length === 0) return;
		serviceWatch.stop();
		try {
			await withProjectLifecycleLock(ctx.projectName, ctx.root, async () => {
				const keepers = await readRunsKeepingServices(ctx.root, {
					projectName: ctx.projectName,
					sessionId: runClaim.sessionId,
				});
				if (keepers.length > 0) return;

				if (hasCompose) {
					ctx.ensureComposeFile();
					await ctx.runtime
						.down({
							root: ctx.root,
							projectName: ctx.projectName,
							model: ctx.composeModel(),
							composeFile: ctx.composeFile,
							verbose: false,
							removeVolumes: false,
						})
						.catch(() => {});
				}
				for (const { name, stack } of stacks) {
					await envVars
						.execTeardown(
							stack.down({
								projectName: ctx.projectName,
								root: ctx.root,
								removeVolumes: false,
							}),
							{ secrets: false, timeoutMs: 120_000 },
						)
						.catch(() => {});
					stacksUp.delete(name);
				}
				await withdrawHostRoutes({
					root: ctx.root,
					pid: process.pid,
				}).catch(() => {});
				await recordTeardown(ctx, {
					sessionId: runClaim.sessionId,
					runtimes: [
						...(hasCompose ? [ctx.runtime.name] : []),
						...stacks.map(({ name }) => name),
					],
					removeVolumes: false,
				}).catch(() => {});
				await runClaim
					.retireRun({ containersDown: hasCompose })
					.catch(() => {});
			});
		} catch {
			// Best-effort cleanup: never mask the original boot failure.
		}
	}

	/** The selection and preparation plan a start with these options makes. */
	function planFor(options: PrepareOptions) {
		const startPlan = ctx.getStartPlan(options.onlyApps, options.onlyServices);
		const selection = {
			appNames: startPlan.appNames,
			requiredServiceKeys: startPlan.requiredServiceKeys,
		};
		const plan = planPreparation(
			config,
			services,
			{
				requiredServiceKeys: selection.requiredServiceKeys,
				apps: startPlan.apps,
				root: ctx.root,
			},
			{
				prepare: options.prepare ?? "all",
				seed: options.seed ?? "auto",
				schema: options.schema ?? "migrate",
				spawn: options.startServers ?? true,
			},
		);
		return { apps: startPlan.apps, selection, plan };
	}

	async function secretsSession(options: PrepareOptions): Promise<void> {
		const { apps, plan } = planFor(options);
		if (!plan.secrets) return;
		const startServers = options.startServers ?? true;
		const productionBuild = options.productionBuild ?? (startServers && isCI());
		await preflightStartSecrets({
			...plan.secrets,
			signal: options.signal,
			appEnv: (name) => envVars.buildPreflightAppEnv(name, productionBuild),
			requiredApps: startServers ? startableApps(apps, productionBuild) : {},
		});
	}

	function prepare(options: PrepareOptions = {}): Promise<Prepared> {
		return coordinator.start(
			(signal) =>
				prepareEnvironment({
					...options,
					signal: anySignal(signal, options.signal),
				}),
			options.signal,
			() => false,
		);
	}

	async function prepareEnvironment(
		options: PrepareOptions,
	): Promise<Prepared> {
		const { signal, onPhase, prepare: mode = "all" } = options;
		signal?.throwIfAborted();

		async function phase<T>(
			name: string,
			work: () => Promise<T>,
			phaseSignal: AbortSignal | undefined = signal,
		): Promise<T> {
			const elapsed = startTimer();
			try {
				phaseSignal?.throwIfAborted();
				return await work();
			} finally {
				onPhase?.(name, elapsed());
			}
		}

		const {
			verbose = config.options?.verbose ?? true,
			wait = true,
			startServers = true,
			// One decision for the whole start: containers, migrations, the seed
			// and the apps all get the env of the commands that run. Without
			// servers the caller runs its own processes (the CLI's dev servers,
			// `startServers()`, `exec`), which are development unless asked.
			productionBuild = startServers && isCI(),
			seed: seedMode = "auto",
			schema = "migrate",
			onlyApps,
			onlyServices,
			autoStartDocker = config.docker?.autoStart,
		} = options;

		const { apps, selection, plan } = planFor(options);
		if (startServers && mode === "all") {
			assertAppWorkingDirectories(apps, ctx.root, productionBuild);
		}

		// Cross-repo links: checked on full starts (`mode === "all"`), never
		// blocking containers-only helpers like `prisma` or `sql`.
		if (
			options.checkLinks !== false &&
			mode === "all" &&
			config.links &&
			Object.keys(config.links).length > 0
		) {
			const { inspections } = await resolveLiveLinksAsync(
				ctx.root,
				config.links,
			);
			const issues = linkStartupIssues(inspections);
			for (const warning of issues.warnings) {
				serviceWatch.notify(warning, true);
			}
			if (issues.errors.length > 0) {
				throw new Error(issues.errors.join("\n"));
			}
		}

		// `node: "project"`: which Node every process gets, or why it is PATH's.
		const projectNode = mode === "all" ? ctx.projectNode : undefined;
		if (projectNode?.install && verbose) {
			const chosen = describeNodeInstall(projectNode);
			ctx.output.log(formatDone(`Running on ${chosen}`));
		}
		if (projectNode?.problem) ctx.output.log(formatWarn(projectNode.problem));

		const hasServices = selection.requiredServiceKeys.length > 0;
		const prepared = (
			seed: PreparedSeed,
			servicesReady?: BackgroundServices,
		): Prepared => ({
			selection,
			apps,
			hasServices,
			productionBuild,
			verbose,
			watchdog: options.watchdog !== false,
			seed,
			onPhase,
			...(servicesReady ? { servicesReady } : {}),
		});

		// From the plan, before anything runs: the hooks and `runSeed` are told
		// the selection this preparation makes.
		latest = { plan, prepared: prepared({ kind: "none" }) };

		ctx.onSecretsWait = (ms) => onPhase?.("secrets", ms);
		containersStartedInCurrentBoot = false;
		const prefetchController = new AbortController();
		const prefetchSignal = anySignal(signal, prefetchController.signal);
		const preflightPromise = plan.secrets
			? preflightStartSecrets({
					...plan.secrets,
					signal: prefetchSignal,
					appEnv: (name) => envVars.buildPreflightAppEnv(name, productionBuild),
					requiredApps: startServers
						? startableApps(apps, productionBuild)
						: {},
				})
			: undefined;
		if (preflightPromise) {
			void preflightPromise.catch(() => {});
			if (signal)
				registerAbortCleanup(signal, Promise.allSettled([preflightPromise]));
		}

		try {
			// Before the port block, the claim and the first container: an
			// expired Infisical session, HTTP 401, or missing required secret
			// stops the start here instead of creating orphan containers.
			if (preflightPromise) {
				await preflightPromise;
			}

			// After the session: an expired one changes nothing on the way out.
			if (options.replaceStaleStacks) {
				await replaceStaleStacksOn(
					ctx.runtime,
					{ root: ctx.root, projectPrefix: config.projectPrefix },
					Object.values(ctx.ports),
					{ signal, verbose },
				);
			}

			await ctx.prepareStartAsync(onlyApps, onlyServices, signal);

			if (hasServices) broughtUp = "services";
			else if (broughtUp === "unknown") broughtUp = "none";

			const portMap = toPortMap(ports);
			const targetPorts: Record<string, number> = {};
			for (const serviceKey of selection.requiredServiceKeys) {
				for (const name of [serviceKey, `${serviceKey}Secondary`]) {
					const port = portMap[name];
					if (port !== undefined) {
						targetPorts[name] = port;
					}
				}
			}

			// Claimed before anything is created, so the sweep never sees a fresh
			// container as unowned. The claim outlives this process: `stop()`
			// retires it, `releaseRun()` releases it, and the sweep reads an
			// owner that died without either as a crash.
			if (hasServices) {
				await runClaim.claimRun({
					...options.claim,
					production: productionBuild,
					signal,
				});
				// A script that starts containers and then crashes needs someone to
				// clean up after it, exactly as a `buncargo dev` does.
				if (options.watchdog !== false) ensureWatchdog();
			}

			if (options.banner) {
				ctx.logInfo(
					productionBuild ? "Production Environment" : "Dev Environment",
					undefined,
					selection,
				);
			}

			// Both subsets must fingerprint the same Compose artifact.
			let artifactReady = false;

			async function ensureSubset(
				subset: Record<string, ResolvedService>,
				noDeps = false,
				subsetOptions: {
					quiet?: boolean;
					signal?: AbortSignal;
					onServiceReady?: (name: string) => void;
				} = {},
			) {
				const stepSignal = subsetOptions.signal ?? signal;
				const stepVerbose = subsetOptions.quiet ? false : verbose;
				// Stacks start themselves, beside Compose rather than after it.
				const compose = composeServicesOf(subset);
				const stacks = stacksForServices(config, Object.keys(subset));
				if (Object.keys(compose).length === 0 && stacks.length === 0) {
					return;
				}

				async function composeUp() {
					if (!artifactReady) {
						ctx.ensureComposeFile();
						artifactReady = true;
					}

					const { started, assignedHostPorts } = await ensureServicesRunning({
						signal: stepSignal,
						runtime: ctx.runtime,
						root: ctx.root,
						projectName: ctx.projectName,
						projectPrefix: config.projectPrefix,
						envVars: envVars.buildEnvVars(productionBuild),
						services: compose,
						noDeps,
						ports: targetPorts,
						model: ctx.composeModel(),
						composeFile: ctx.composeFile,
						verbose: stepVerbose,
						wait,
						autoStartRuntime: autoStartDocker,
						runtimeStartCommand: config.docker?.startCommand,
						assignedPorts: ctx.assignedPortTargets(Object.keys(compose)),
						onServiceReady: subsetOptions.onServiceReady,
					});
					if (started) containersStartedInCurrentBoot = true;
					// Before the dotenv, migrations and anything else that reads a
					// service's port.
					ctx.adoptAssignedPorts(assignedHostPorts);
				}

				// One hold over Compose and the stacks: the sweep and `stop` take the
				// same lock, so neither can tear a stack down while it comes up. The
				// lock is not reentrant; nothing inside may take it again. Every
				// step settles before it is released: one failing must not free the
				// lock while `compose up` or another stack is still coming up.
				await phase(
					"containers",
					() =>
						withProjectLifecycleLock(
							ctx.projectName,
							ctx.root,
							async () => {
								const results = await Promise.allSettled([
									Object.keys(compose).length > 0 ? composeUp() : undefined,
									...stacks.map(async ({ name, stack }) => {
										containersStartedInCurrentBoot = true;
										await withDeadline(
											(stackSignal) => stack.up(hookContext(stackSignal)),
											STEP_TIMEOUT_MS,
											stepSignal,
										);
										stacksUp.add(name);
									}),
								]);
								for (const result of results) {
									if (result.status === "rejected") throw result.reason;
								}
							},
							{ signal: stepSignal },
						),
					stepSignal,
				);
			}

			const seedRequiresServices = config.seed?.requiredServices?.length !== 0;
			const hasLateServices = Object.keys(plan.lateServices).length > 0;
			const canOverlapServices = canOverlapServicesWithApps({
				hasServices,
				mode,
				startServers,
				seedMode,
				hasSeed: config.seed !== undefined,
				seedSelected: plan.seedSelected,
				seedBeforeApps: config.seed?.beforeApps,
				seedAfterApps: plan.seedAfterApps,
				seedRequiresServices,
				hasBeforeServersHook: config.hooks?.beforeServers !== undefined,
				hasAssignedPortTargets: () =>
					Object.keys(
						ctx.assignedPortTargets(
							Object.keys(
								composeServicesOf({
									...plan.earlyServices,
									...plan.lateServices,
								}),
							),
						),
					).length > 0,
				apps,
			});

			if (canOverlapServices) {
				await phase("dotenv", () => syncConfiguredEnvFile(verbose));
				for (const path of renderGeneratedFiles(ctx, envVars)) {
					if (verbose) ctx.output.log(formatDone(`Generated ${path}`));
				}

				if (seedMode !== "skip" && plan.seedMissingApps.length > 0 && verbose) {
					ctx.output.log(
						formatWarn(
							seedSkippedLine(plan.seedMissingApps, Object.keys(apps)),
						),
					);
				}

				// When `afterPreparation` services require the pre-app seed to finish
				// before they start, run that seed inside `bgPromise` right ahead of
				// `lateServices` so service-free apps still start immediately.
				const needsBackgroundSeed =
					config.seed !== undefined &&
					seedMode !== "skip" &&
					!plan.seedAfterApps &&
					!plan.seedOverlaps &&
					plan.seedSelected;
				const seed: PreparedSeed = needsBackgroundSeed
					? { kind: "none" }
					: await prepareSeed(plan, seedMode, (seedOptions) =>
							phase("seed", () =>
								runSeed({ verbose, productionBuild, signal, ...seedOptions }),
							),
						);

				const servicesController = new AbortController();
				const onCallerAbort = () =>
					servicesController.abort(abortError(signal));
				if (signal?.aborted) onCallerAbort();
				else signal?.addEventListener("abort", onCallerAbort, { once: true });

				const bgSignal = servicesController.signal;
				let bgSettled = false;
				let servicesReadyRef: BackgroundServices | undefined;
				const bgPromise = (async () => {
					if (verbose) {
						ctx.output.log(formatStep("🐳 Starting containers..."));
					}

					// When every migration explicitly declares its `requiredServices`
					// and they form a proper subset of `earlyServices` (e.g. Postgres
					// ready before Cube), overlap preparation as soon as those services
					// pass readiness instead of waiting for unrelated slow containers.
					const earlyNames = Object.keys(plan.earlyServices);
					const composeEarlySet = new Set(
						Object.keys(composeServicesOf(plan.earlyServices)),
					);
					const hasAssignedPorts =
						Object.keys(ctx.assignedPortTargets(earlyNames)).length > 0;
					const canOverlapPrepare =
						wait &&
						!hasAssignedPorts &&
						!plan.beforeMigrations &&
						earlyNames.length > 1 &&
						plan.migrations.length > 0 &&
						plan.migrations.every(
							(m) =>
								Array.isArray(m.requiredServices) &&
								m.requiredServices.length > 0 &&
								m.requiredServices.every((s) => composeEarlySet.has(s)),
						);
					const neededForPrepare = canOverlapPrepare
						? new Set(plan.migrations.flatMap((m) => m.requiredServices ?? []))
						: undefined;
					const overlapPrepare =
						neededForPrepare !== undefined &&
						neededForPrepare.size < earlyNames.length;

					const readyEarly = new Set<string>();
					let preparePromise: Promise<void> | undefined;
					const launchPrepare = () =>
						runPrepareSteps(plan, {
							verbose,
							production: productionBuild,
							schema,
							generate: true,
							signal: bgSignal,
							onPhase,
							background: true,
						});

					const ensurePromise = ensureSubset(plan.earlyServices, false, {
						quiet: true,
						signal: bgSignal,
						onServiceReady: overlapPrepare
							? (name) => {
									readyEarly.add(name);
									if (
										!preparePromise &&
										[...neededForPrepare].every((s) => readyEarly.has(s))
									) {
										preparePromise = launchPrepare();
										void preparePromise.catch(() => {});
									}
								}
							: undefined,
					});

					if (overlapPrepare) {
						const ensureResult = await Promise.allSettled([ensurePromise]);
						if (ensureResult[0].status === "rejected") {
							servicesController.abort(ensureResult[0].reason);
							if (preparePromise) await Promise.allSettled([preparePromise]);
							throw ensureResult[0].reason;
						}
						if (preparePromise) {
							await preparePromise;
						}
					} else {
						await ensurePromise;
					}

					if (verbose) {
						ctx.output.log(formatDone("Containers started"));
					}
					serviceWatch.watch(earlyNames);
					if (wait) runClaim.servicesReady(earlyNames);

					if (!preparePromise) {
						await launchPrepare();
					}

					const afterContainersReady = config.hooks?.afterContainersReady;
					if (afterContainersReady && plan.afterContainersReady) {
						await phase(
							"container hooks",
							() =>
								withDeadline(
									(hookSignal) => afterContainersReady(hookContext(hookSignal)),
									STEP_TIMEOUT_MS,
									bgSignal,
								),
							bgSignal,
						);
					}

					if (needsBackgroundSeed) {
						const outcome = await phase(
							"seed",
							() => runSeed({ verbose, productionBuild, signal: bgSignal }),
							bgSignal,
						);
						assertSeedSucceeded(outcome);
					}

					if (hasLateServices) {
						await ensureSubset(plan.lateServices, true, {
							quiet: true,
							signal: bgSignal,
						});
						serviceWatch.watch(Object.keys(plan.lateServices));
						if (wait) runClaim.servicesReady(Object.keys(plan.lateServices));
					}
				})()
					.catch(async (error) => {
						await teardownFailedBoot();
						throw error;
					})
					.finally(() => {
						bgSettled = true;
						signal?.removeEventListener("abort", onCallerAbort);
						if (pendingBackgroundServices === servicesReadyRef) {
							pendingBackgroundServices = undefined;
						}
					});
				void bgPromise.catch(() => {});

				const servicesReady: BackgroundServices = {
					promise: bgPromise,
					cancel: (error?: unknown) => {
						if (!bgSettled) servicesController.abort(error);
					},
					settled: async () => {
						await Promise.allSettled([bgPromise]);
					},
				};
				servicesReadyRef = servicesReady;
				pendingBackgroundServices = servicesReady;

				const result = prepared(seed, servicesReady);
				latest = { plan, prepared: result };
				return result;
			}

			if (hasServices) {
				await ensureSubset(plan.earlyServices);
				serviceWatch.watch(Object.keys(plan.earlyServices));
				if (wait) runClaim.servicesReady(Object.keys(plan.earlyServices));
			}

			// Before migrations, not just before servers: Prisma and friends read
			// `.env` off disk themselves, so a stale port fails the migrate step.
			await phase("dotenv", () => syncConfiguredEnvFile(verbose));

			// Before anything reads them: values not known yet (a tunnel URL, a
			// capture) render as the file's placeholder and re-render later.
			for (const path of renderGeneratedFiles(ctx, envVars)) {
				if (verbose) ctx.output.log(formatDone(`Generated ${path}`));
			}

			if (mode === "containers") return prepared({ kind: "none" });

			try {
				await runPrepareSteps(plan, {
					verbose,
					production: productionBuild,
					schema,
					generate: mode !== "migrate",
					signal,
					onPhase,
				});
				if (mode === "migrate") return prepared({ kind: "none" });

				const afterContainersReady = config.hooks?.afterContainersReady;
				if (afterContainersReady && plan.afterContainersReady) {
					await phase("container hooks", () =>
						withDeadline(
							(hookSignal) => afterContainersReady(hookContext(hookSignal)),
							STEP_TIMEOUT_MS,
							signal,
						),
					);
				}

				if (
					config.seed?.beforeApps === false &&
					!plan.seedAfterApps &&
					Object.keys(plan.lateServices).length > 0 &&
					verbose
				) {
					ctx.output.log(
						formatStep(
							"Seed will run before apps because selected services use afterPreparation.",
						),
					);
				}

				// `--seed` refuses this selection before it starts; an automatic seed says why it skips.
				if (seedMode !== "skip" && plan.seedMissingApps.length > 0 && verbose) {
					ctx.output.log(
						formatWarn(
							seedSkippedLine(plan.seedMissingApps, Object.keys(apps)),
						),
					);
				}

				const seed = await prepareSeed(plan, seedMode, (seedOptions) =>
					phase("seed", () =>
						runSeed({ verbose, productionBuild, signal, ...seedOptions }),
					),
				);

				// Early jobs already completed. --no-deps prevents Compose from rerunning them.
				await ensureSubset(plan.lateServices, true);
				serviceWatch.watch(Object.keys(plan.lateServices));
				if (wait) runClaim.servicesReady(Object.keys(plan.lateServices));

				const result = prepared(seed);
				latest = { plan, prepared: result };
				return result;
			} catch (error) {
				await teardownFailedBoot();
				throw error;
			}
		} catch (error) {
			prefetchController.abort(error);
			if (preflightPromise) await Promise.allSettled([preflightPromise]);
			throw error;
		}
	}

	/**
	 * The seed's place in this start. A forced seed runs here and hands its
	 * outcome to the caller, who chose to force it; an automatic one that
	 * fails fails the start.
	 */
	async function prepareSeed(
		plan: PreparationPlan,
		mode: "auto" | "force" | "skip",
		run: (options: { force?: boolean }) => Promise<SeedOutcome>,
	): Promise<PreparedSeed> {
		if (mode === "skip") return { kind: "none" };
		if (plan.seedAfterApps) {
			return {
				kind: "after-apps",
				apps: plan.seedAfterApps,
				beforeOtherApps: plan.seedBeforeOtherApps,
				force: mode === "force",
				requiresServices: config.seed?.requiredServices?.length !== 0,
			};
		}
		if (mode === "force") {
			if (config.seed && !plan.seedSelected) {
				return { kind: "ran", outcome: { status: "not-needed" } };
			}
			return { kind: "ran", outcome: await run({ force: true }) };
		}

		if (plan.seedOverlaps) return { kind: "overlap" };
		if (!plan.seedSelected) return { kind: "none" };

		const outcome = await run({});
		assertSeedSucceeded(outcome);
		return { kind: "ran", outcome };
	}

	async function withServices<T>(
		names: readonly string[],
		options: WithServicesOptions,
		command: (started: ServicesStarted) => Promise<T>,
	): Promise<T> {
		const { after = "release", prepare: mode = "containers" } = options;
		try {
			const prepared = await prepare({
				...options,
				onlyServices: names,
				startServers: false,
				prepare: mode,
				checkLinks: false,
				seed: options.seed ?? (mode === "all" ? "auto" : "skip"),
			});

			for (const name of names) {
				commandServices.set(name, (commandServices.get(name) ?? 0) + 1);
			}

			try {
				return await command({
					seed:
						prepared.seed.kind === "ran" ? prepared.seed.outcome : undefined,
				});
			} finally {
				for (const name of names) {
					const count = (commandServices.get(name) ?? 1) - 1;
					if (count > 0) commandServices.set(name, count);
					else commandServices.delete(name);
				}
			}
		} finally {
			if (after === "release") {
				serviceWatch.stop();
				await runClaim.releaseRun();
			} else {
				await stop({
					removeVolumes: after.stop.removeVolumes,
					verbose: options.verbose,
				});
			}
		}
	}

	function stop(stopOptions: StopOptions = {}): Promise<void> {
		return coordinator.stop(async () => {
			// A claim lives as long as its directory, and a CI runner's persists
			// between jobs: kept, its claims and every E2E stack's would fill the
			// machine's blocks.
			const releaseClaim = ctx.captureThrowawayClaim();
			if (await stopEnvironment(stopOptions)) await releaseClaim();
		}, stopOptions.signal);
	}

	/**
	 * Whether nothing of the environment is left that could use its block.
	 * Every step runs even when an earlier one fails, and the first failure
	 * is thrown at the end: a `beforeStop` hook that throws must not leave
	 * the apps, their leases, the containers and the entry behind.
	 */
	async function stopEnvironment(stopOptions: StopOptions): Promise<boolean> {
		const {
			verbose = true,
			removeVolumes = false,
			force = false,
			signal,
		} = stopOptions;
		signal?.throwIfAborted();

		const errors: unknown[] = [];
		async function step(work: () => Promise<void>): Promise<boolean> {
			try {
				await work();
				return true;
			} catch (error) {
				errors.push(error);
				return false;
			}
		}

		function settled(nothingLeft: boolean): boolean {
			if (errors.length > 0) throw errors[0];
			return nothingLeft;
		}

		// Before anything comes down: cancel any overlapping preparation so it
		// releases the project lock, and mute container-loss notices.
		if (pendingBackgroundServices) {
			pendingBackgroundServices.cancel(new Error("Environment stopped"));
			await pendingBackgroundServices.settled();
		}
		serviceWatch.stop();

		const beforeStop = config.hooks?.beforeStop;
		if (beforeStop) {
			await step(() =>
				withDeadline(
					(hookSignal) => beforeStop(hookContext(hookSignal)),
					STEP_TIMEOUT_MS,
					signal,
				),
			);
		}

		await step(() => stopDevServers(ctx.ownedServerPids));
		for (const name of Object.keys(ctx.ownedServerPids)) {
			delete ctx.ownedServerPids[name];
		}
		const afterServersStop = config.hooks?.afterServersStop;
		if (afterServersStop) {
			await step(() =>
				withDeadline(
					(hookSignal) => afterServersStop(hookContext(hookSignal)),
					STEP_TIMEOUT_MS,
					signal,
				),
			);
		}
		await step(() => ctx.closeEgressProxy());
		await step(() => runClaim.releaseApps());

		if (appOnlyRun()) {
			// Another run's containers may still use the block, unless the
			// config has none.
			return settled(Object.keys(services).length === 0);
		}

		const hasCompose = Object.keys(composeServicesOf(services)).length > 0;

		// Every stack, not just this run's selection: stop means the environment.
		const stacks = configuredStacks(config);
		let down = true;
		let kept = false;
		if (hasCompose || stacks.length > 0) {
			down = await step(() =>
				withProjectLifecycleLock(
					ctx.projectName,
					ctx.root,
					async () => {
						// Read under the lock every start takes before its
						// containers: no run can claim them between this and the
						// teardown.
						const keepers = force
							? []
							: await readRunsKeepingServices(ctx.root, {
									projectName: ctx.projectName,
									sessionId: runClaim.sessionId,
								});
						if (keepers.length > 0) {
							kept = true;
							if (verbose) {
								const pids = keepers.map((run) => run.pid).join(", ");
								ctx.output.log(
									formatStep(
										`Kept ${ctx.projectName}'s services: another run uses them (pid ${pids}). stop({ force: true }) tears them down anyway.`,
									),
								);
							}
							return;
						}

						// Each comes down whatever the one before did: a stack that
						// fails must not leave the rest up. The first failure is
						// thrown once all have been tried.
						const failures: unknown[] = [];
						if (hasCompose) {
							ctx.ensureComposeFile();
							await ctx.runtime
								.down({
									root: ctx.root,
									projectName: ctx.projectName,
									model: ctx.composeModel(),
									composeFile: ctx.composeFile,
									verbose,
									removeVolumes,
									signal,
								})
								.catch((error: unknown) => failures.push(error));
						}

						for (const { name, stack } of stacks) {
							try {
								await envVars.execTeardown(
									stack.down({
										projectName: ctx.projectName,
										root: ctx.root,
										removeVolumes,
									}),
									{ secrets: false, signal, timeoutMs: 120_000 },
								);
								if (verbose) ctx.output.log(formatDone(`Stopped ${name}`));
							} catch (error) {
								failures.push(error);
							}
						}

						if (failures.length > 0) throw failures[0];
					},
					{ signal },
				),
			);
			down &&= !kept;

			if (down) {
				await step(() =>
					recordTeardown(ctx, {
						sessionId: runClaim.sessionId,
						runtimes: [
							...(hasCompose ? [ctx.runtime.name] : []),
							...stacks.map(({ name }) => name),
						],
						removeVolumes,
					}),
				);
			}
		}

		// Containers that did not come down, or that another run keeps, stay
		// on record, released, for the next `stop` or the sweep to find.
		await step(() =>
			down
				? runClaim.retireRun({ containersDown: hasCompose })
				: runClaim.releaseRun(),
		);

		if (down || kept) {
			broughtUp = "unknown";
			stacksUp.clear();
		}

		return settled(down);
	}

	async function isRunning(): Promise<boolean> {
		if (appOnlyRun()) {
			return false;
		}

		const stacks = configuredStacks(config);
		if (!stacks.every(({ name }) => stacksUp.has(name))) return false;

		// A job's container has exited once it did its work.
		const compose = Object.fromEntries(
			Object.entries(composeServicesOf(services)).filter(
				([, service]) => service.kind !== "job",
			),
		);
		const names = resolveComposeServiceNames(services, Object.keys(compose));
		if (names.length === 0) return stacks.length > 0;

		// Throws when the runtime cannot answer, which is not running either.
		const states = await projectServiceStates(
			ctx.runtime,
			ctx.projectName,
		).catch(() => []);

		const running = new Set(
			states.filter((state) => state.serving).map((state) => state.service),
		);
		return names.every((name) => running.has(name));
	}

	return {
		start,
		prepare,
		secretsSession,
		teardownFailedBoot,
		stop,
		withServices,
		isRunning,
		runSeed,
		readied: (service) => commandServices.has(service),
		ensureWatchdog,
	};
}

/**
 * Whether containers + migrations can overlap with service-free apps: no
 * synchronous pre-app seed is required before apps start (no seed configured,
 * `seed.beforeApps: false`, or a service-free `seed.afterApps`), no service
 * uses runtime-assigned ports, no user `beforeServers` hook expects containers
 * up first, and at least one startable app declares no `requiredServices`.
 */
function canOverlapServicesWithApps(input: {
	hasServices: boolean;
	mode: NonNullable<PrepareOptions["prepare"]>;
	startServers: boolean;
	seedMode: NonNullable<PrepareOptions["seed"]>;
	hasSeed: boolean;
	seedSelected: boolean;
	seedBeforeApps: boolean | undefined;
	seedAfterApps: readonly string[] | undefined;
	seedRequiresServices: boolean;
	hasBeforeServersHook: boolean;
	hasAssignedPortTargets: () => boolean;
	apps: Readonly<Record<string, ResolvedApp>>;
}): boolean {
	if (!input.hasServices || input.mode !== "all" || !input.startServers) {
		return false;
	}
	if (input.seedMode === "force" || input.hasBeforeServersHook) {
		return false;
	}
	const serviceFreeAfterAppsSeed =
		input.seedAfterApps !== undefined && !input.seedRequiresServices;
	const blocksOnPreAppSeed =
		input.hasSeed &&
		input.seedMode !== "skip" &&
		input.seedSelected &&
		input.seedBeforeApps !== false &&
		!serviceFreeAfterAppsSeed;
	if (blocksOnPreAppSeed) {
		return false;
	}
	const hasServiceFreeApp = Object.values(input.apps).some(
		(app) =>
			app.devCommand !== false && (app.requiredServices?.length ?? 0) === 0,
	);
	if (!hasServiceFreeApp) return false;
	return !input.hasAssignedPortTargets();
}
