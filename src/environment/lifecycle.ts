import { join, relative } from "node:path";
import { anySignal, getErrorMessage, once, pick, startTimer } from "hanzio";
import {
	ensureServicesRunning,
	projectServiceStates,
	replaceStaleStacksOn,
	withProjectLifecycleLock,
} from "../container-runtime";
import { CancelledError } from "../core/errors";
// The leaf: the directory loads the hosts daemon, for every command.
import { withdrawHostRoutes } from "../core/hosts/registry";
import { linkStartupIssues, resolveLiveLinksAsync } from "../core/links";
import { describeNodeInstall } from "../core/node-installs";
import { toPortMap, toUrlMap } from "../core/ports";
import { stopDevServers } from "../core/process/dev-servers";
import { cliName, isCI } from "../core/runtime-flags";
import { type BackgroundTask, startBackgroundTask } from "../core/scope";
import { formatDone, formatStep, formatWarn, plural } from "../core/style";
import { resolveComposeServiceNames, startableApps } from "../planning";
import { resolvePrismaConfig } from "../prisma/config";
import {
	appliedMigrationCount,
	missingAppliedMigrations,
	readMigrationRows,
} from "../prisma/migrations-applied";
import { migrationsFor } from "../prisma/migrations-for";
import { PRISMA8_STATUS, prisma8Advice } from "../prisma/prisma8";
import { generatePrismaClient, prismaClientStale } from "../prisma/schema-hash";
import { usesPrisma8 } from "../prisma/version";
import type {
	DevServerPids,
	MigrationConfig,
	ResolvedService,
	SeedOutcome,
	SeedRunOptions,
	ServicesStarted,
	StartOptions,
	StopOptions,
	WithServicesOptions,
} from "../types";
import { recordTeardown } from "./container-loss";
import type { DevEnvContext, StartSelection } from "./context";
import { syncEnvFiles } from "./env-file";
import {
	type DevEnvVarsApi,
	type HookCallback,
	runHook,
	STEP_TIMEOUT_MS,
} from "./env-vars";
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
	type ResolvedStack,
	stacksForServices,
} from "./stacks";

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

/** `options` with the defaults a start reads filled, decided once for all of it. */
function withDefaults(
	options: PrepareOptions,
	config: LifecycleContext["config"],
) {
	const { startServers = true } = options;
	return {
		...options,
		startServers,
		prepare: options.prepare ?? "all",
		seed: options.seed ?? "auto",
		schema: options.schema ?? "migrate",
		wait: options.wait ?? true,
		verbose: options.verbose ?? config.options?.verbose ?? true,
		// One decision for the whole start: containers, migrations, the seed
		// and the apps all get the env of the commands that run. Without
		// servers the caller runs its own processes (the CLI's dev servers,
		// `startServers()`, `exec`), which are development unless asked.
		productionBuild: options.productionBuild ?? (startServers && isCI()),
	};
}
type StartSettings = ReturnType<typeof withDefaults>;

/** One start's selection and what its preparation does with it. */
interface PlannedStart {
	readonly apps: Prepared["apps"];
	readonly selection: StartSelection;
	readonly plan: PreparationPlan;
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
	| "hosts"
	| "services"
	| "runtime"
	| "getStartPlan"
	| "prepareStartAsync"
	| "captureThrowawayClaim"
	| "suffix"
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
	const hasCompose = Object.keys(composeServicesOf(services)).length > 0;

	/** What the latest preparation planned, for `runSeed` and the hooks. */
	let latest: PlannedStart | undefined;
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

	/** Run a hook, a check or a stack's `up`, told what the latest preparation selected. */
	function callHook<T>(hook: HookCallback<T>, signal?: AbortSignal) {
		return runHook(envVars, hook, signal, latest?.selection);
	}

	/** Migrations and generation. `background`: beside the apps, whose output owns the terminal. */
	async function runPrepareSteps(
		plan: PreparationPlan,
		settings: StartSettings,
		background = false,
	): Promise<void> {
		const { verbose, signal, onPhase } = settings;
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
				settings.productionBuild,
			);

		const beforeMigrations = config.hooks?.beforeMigrations;
		if (beforeMigrations && plan.beforeMigrations) {
			await callHook(beforeMigrations, signal);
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
					async ({ name, check }) => {
						if (!check) {
							const isPrismaDeploy =
								settings.schema === "migrate" && name === "prisma";
							return isPrismaDeploy && (await prismaUpToDate(verbose, signal));
						}
						const needed = await callHook(check, signal);
						if (!needed && verbose) {
							ctx.output.log(formatDone(`Migration "${name}" up to date`));
						}
						return !needed;
					},
					// Read per line: a TUI takes the output over while these run.
					(line) => (background ? ctx.output.log(line) : console.error(line)),
				);
			} catch (error) {
				await explainFailedDeploy(migrations, signal);
				throw error;
			} finally {
				onPhase?.("migrations", elapsed());
			}

			if (verbose) {
				ctx.output.log(formatDone("Migrations complete"));
			}
		}

		const generates = plan.prismaSelected && settings.prepare !== "migrate";
		if (!config.prisma?.generate || !generates) return;
		const { generate, generateCheck } = config.prisma;
		const { cwd, schema } = resolvePrismaConfig(config.prisma);
		const generateNeeded =
			!generateCheck ||
			(generateCheck === "schema-hash"
				? prismaClientStale(ctx.root, cwd, schema)
				: await callHook(generateCheck, signal));
		if (!generateNeeded) return;

		if (verbose) {
			ctx.output.log(formatStep("📦 Generating Prisma client..."));
		}

		const elapsed = startTimer();
		try {
			await generatePrismaClient(ctx.root, cwd, schema, () =>
				execute(generate, {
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

		const {
			cwd,
			service: serviceKey,
			urlEnvVar,
		} = resolvePrismaConfig(config.prisma);
		// Whether Prisma 8 has anything to do depends on its emitted contract
		// too, which only its CLI can find.
		if (usesPrisma8(join(ctx.root, cwd))) return false;
		const service = services[serviceKey];
		const url = toUrlMap(ctx.loopbackUrls)[serviceKey];
		const computed: Record<string, string> = envVars.buildEnvVars();
		if (!service || computed[urlEnvVar] !== url) return false;

		const count = await appliedMigrationCount(
			{ root: ctx.root, prisma: config.prisma, service, url, signal },
			readMigrationRows,
		);
		if (count === undefined) return false;

		if (verbose) ctx.output.log(formatDone(`Migrations up to date (${count})`));
		return true;
	}

	/**
	 * After a failed deploy only, so a healthy start pays nothing: a database
	 * that applied migrations this checkout no longer has fails `migrate
	 * deploy` with a message that does not say so, and Prisma 8's messages
	 * name none of buncargo's commands.
	 */
	async function explainFailedDeploy(
		migrations: readonly MigrationConfig[],
		signal?: AbortSignal,
	): Promise<void> {
		if (signal?.aborted || !config.prisma) return;
		if (!migrations.some((migration) => migration.name === "prisma")) return;

		const prisma = resolvePrismaConfig(config.prisma);
		const url = toUrlMap(ctx.loopbackUrls)[prisma.service];
		if (!url) return;

		const bin = cliName();
		const cli = bin === "buncargo" ? "bunx buncargo" : bin;

		if (usesPrisma8(join(ctx.root, prisma.cwd))) {
			const [status, madeByPrisma7] = await Promise.all([
				envVars.exec(PRISMA8_STATUS, {
					cwd: prisma.cwd,
					throwOnError: false,
					timeoutMs: STEP_TIMEOUT_MS,
					signal,
				}),
				readMigrationRows(url, signal).then(
					() => true,
					() => false,
				),
			]);
			const advice = prisma8Advice({
				status: status.stdout,
				madeByPrisma7,
				cli,
			});
			if (advice) console.error(formatWarn(advice));
			return;
		}

		const missing = await missingAppliedMigrations(
			url,
			join(ctx.root, prisma.cwd, prisma.migrations),
			readMigrationRows,
		);
		if (!missing?.length) return;

		const migrationCount = plural(missing.length, "migration");
		console.error(
			formatWarn(
				`The database applied ${migrationCount} this checkout no longer has (${missing.join(", ")}): the chain was squashed or rewritten. Only recreating the database gets past it, and that drops its data: ${cli} dev --reset --yes. Ask before running it.`,
			),
		);
	}

	function runSeed(options: SeedRunOptions = {}): Promise<SeedOutcome> {
		if (latest && !latest.plan.seedSelected && !options.force) {
			return Promise.resolve({ status: "not-needed" });
		}

		return runSeedIfNeeded(ctx, envVars, options, latest?.selection);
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
			async (startSignal) => {
				const signal = anySignal(startSignal, startOptions.signal);
				const options = withDefaults({ ...startOptions, signal }, config);
				const prepared = await prepareEnvironment({
					...options,
					banner: options.verbose,
				});
				const { servicesReady, verbose } = prepared;

				const spawns =
					options.startServers &&
					options.prepare === "all" &&
					Object.keys(prepared.apps).length > 0;
				if (!spawns) {
					await runClaim.flushPatches();
					return null;
				}

				try {
					const claimed = await appPipeline.claimApps(prepared, { signal });
					const pids = await appPipeline.spawn(claimed, {
						signal,
						onSeedReady: () => {
							if (verbose) ctx.output.log(formatDone("All servers ready"));
						},
					});

					containersStartedInCurrentBoot = false;
					if (verbose) ctx.output.log(formatDone("Environment ready"));
					return pids;
				} catch (error) {
					// `spawn()` stops containers still coming up; `claimApps()` does not.
					await servicesReady?.interrupt(error);
					await teardownFailedBoot();
					throw error;
				}
			},
			startOptions.signal,
			(pids) => pids !== null && Object.keys(pids).length > 0,
		);
	}

	/** The other live runs using this project's services. Read under the project's lock. */
	function otherLiveRuns() {
		return readRunsKeepingServices(ctx.root, {
			projectName: ctx.projectName,
			sessionId: runClaim.sessionId,
		});
	}

	/**
	 * Take the containers and `stacks` down, under the project's lock. Each
	 * comes down whatever the one before did: a stack that fails must not leave
	 * the rest up. Resolves with what failed.
	 */
	async function downServices(
		stacks: readonly ResolvedStack[],
		options: { verbose: boolean; removeVolumes: boolean; signal?: AbortSignal },
	): Promise<unknown[]> {
		const { verbose, removeVolumes, signal } = options;
		const { root, projectName } = ctx;
		const failures: unknown[] = [];
		if (hasCompose) {
			ctx.ensureComposeFile();
			await ctx.runtime
				.down({
					root,
					projectName,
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
					stack.down({ projectName, root, removeVolumes }),
					{ secrets: false, signal, timeoutMs: 120_000 },
				);
				if (verbose) ctx.output.log(formatDone(`Stopped ${name}`));
			} catch (error) {
				failures.push(error);
			}
		}
		return failures;
	}

	/** Record that the containers and `stacks` came down on purpose. */
	function recordDown(
		stacks: readonly ResolvedStack[],
		removeVolumes: boolean,
	) {
		return recordTeardown(ctx, {
			sessionId: runClaim.sessionId,
			runtimes: [
				...(hasCompose ? [ctx.runtime.name] : []),
				...stacks.map(({ name }) => name),
			],
			removeVolumes,
		});
	}

	/**
	 * Tear down containers started during a boot that failed before becoming
	 * ready, without touching volumes or another live run's containers.
	 */
	async function teardownFailedBoot(): Promise<void> {
		if (!containersStartedInCurrentBoot) return;
		containersStartedInCurrentBoot = false;
		const stacks = configuredStacks(config).filter(({ name }) =>
			stacksUp.has(name),
		);
		if (!hasCompose && stacks.length === 0) return;
		serviceWatch.stop();
		try {
			await withProjectLifecycleLock(ctx.projectName, ctx.root, async () => {
				if ((await otherLiveRuns()).length > 0) return;

				await downServices(stacks, { verbose: false, removeVolumes: false });
				for (const { name } of stacks) stacksUp.delete(name);
				await withdrawHostRoutes({ root: ctx.root, pid: process.pid }).catch(
					() => {},
				);
				await recordDown(stacks, false).catch(() => {});
				await runClaim
					.retireRun({ containersDown: hasCompose })
					.catch(() => {});
			});
		} catch {
			// Best-effort cleanup: never mask the original boot failure.
		}
	}

	/** The selection and preparation plan a start with these options makes. */
	function planFor(options: StartSettings): PlannedStart {
		const { apps, appNames, requiredServiceKeys } = ctx.getStartPlan(
			options.onlyApps,
			options.onlyServices,
		);
		const plan = planPreparation(
			config,
			services,
			{ requiredServiceKeys, apps, root: ctx.root },
			migrationsFor(config, ctx.root, {
				schema: options.schema,
				devDatabase: ctx.suffix === undefined,
			}),
			{
				prepare: options.prepare,
				seed: options.seed,
				spawn: options.startServers,
			},
		);
		return { apps, selection: { appNames, requiredServiceKeys }, plan };
	}

	/** Check the Infisical session and the required secrets of a planned start. */
	async function preflightSecrets(
		{ apps, plan }: PlannedStart,
		{ startServers, productionBuild, signal }: StartSettings,
	): Promise<void> {
		if (!plan.secrets) return;
		await preflightStartSecrets({
			...plan.secrets,
			signal,
			appEnv: (name) => envVars.buildPreflightAppEnv(name, productionBuild),
			requiredApps: startServers ? startableApps(apps, productionBuild) : {},
		});
	}

	async function secretsSession(options: PrepareOptions): Promise<void> {
		const settings = withDefaults(options, config);
		await preflightSecrets(planFor(settings), settings);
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
		requested: PrepareOptions,
	): Promise<Prepared> {
		if (config.requireLocalHttps && !ctx.hosts?.active) {
			throw new Error(
				"This profile requires local HTTPS. Start it with buncargo dev --profile=<name> so the hosts daemon can serve its routes.",
			);
		}
		const options = withDefaults(requested, config);
		const { signal, onPhase, verbose, wait, productionBuild } = options;
		const mode = options.prepare;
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

		const planned = planFor(options);
		const { apps, selection, plan } = planned;
		if (options.startServers && mode === "all") {
			assertAppWorkingDirectories(apps, ctx.root, productionBuild);
		}

		// Cross-repo links: checked on full starts (`mode === "all"`), never
		// blocking containers-only helpers like `prisma` or `sql`.
		if (options.checkLinks !== false && mode === "all") {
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
			servicesReady,
		});

		// From the plan, before anything runs: the hooks and `runSeed` are told
		// the selection this preparation makes.
		latest = planned;
		ctx.onSecretsWait = (ms) => onPhase?.("secrets", ms);
		containersStartedInCurrentBoot = false;

		// Before the port block, the claim and the first container: an
		// expired Infisical session, HTTP 401, or missing required secret
		// stops the start here instead of creating orphan containers.
		await preflightSecrets(planned, options);

		// After the session: an expired one changes nothing on the way out.
		if (options.replaceStaleStacks) {
			await replaceStaleStacksOn(
				ctx.runtime,
				{ root: ctx.root, projectPrefix: config.projectPrefix },
				Object.values(ctx.ports),
				{ signal, verbose },
			);
		}

		await ctx.prepareStartAsync(options.onlyApps, options.onlyServices, signal);

		if (hasServices) broughtUp = "services";
		else if (broughtUp === "unknown") broughtUp = "none";

		const targetPorts = pick(
			toPortMap(ports),
			selection.requiredServiceKeys.flatMap((key) => [key, `${key}Secondary`]),
		);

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
		const writeArtifact = once(() => ctx.ensureComposeFile());

		async function ensureSubset(
			subset: Record<string, ResolvedService>,
			step: {
				signal?: AbortSignal;
				quiet?: boolean;
				noDeps?: boolean;
				onServiceReady?: (name: string) => void;
			},
		) {
			// Stacks start themselves, beside Compose rather than after it.
			const compose = composeServicesOf(subset);
			const stacks = stacksForServices(config, Object.keys(subset));
			if (Object.keys(compose).length === 0 && stacks.length === 0) return;

			async function composeUp() {
				writeArtifact();
				const { started, assignedHostPorts } = await ensureServicesRunning({
					signal: step.signal,
					runtime: ctx.runtime,
					root: ctx.root,
					projectName: ctx.projectName,
					projectPrefix: config.projectPrefix,
					envVars: envVars.buildEnvVars(productionBuild),
					services: compose,
					noDeps: step.noDeps,
					ports: targetPorts,
					model: ctx.composeModel(),
					composeFile: ctx.composeFile,
					verbose: verbose && !step.quiet,
					wait,
					autoStartRuntime: options.autoStartDocker ?? config.docker?.autoStart,
					runtimeStartCommand: config.docker?.startCommand,
					assignedPorts: ctx.assignedPortTargets(Object.keys(compose)),
					onServiceReady: step.onServiceReady,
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
									await callHook((context) => stack.up(context), step.signal);
									stacksUp.add(name);
								}),
							]);
							for (const result of results) {
								if (result.status === "rejected") throw result.reason;
							}
						},
						{ signal: step.signal },
					),
				step.signal,
			);
		}

		/** `subset` came up: watch it, and once waited for, publish it `ready`. */
		function markUp(subset: Record<string, ResolvedService>) {
			const names = Object.keys(subset);
			serviceWatch.watch(names);
			if (wait) runClaim.servicesReady(names);
		}

		/**
		 * The dotenvs and generated files. A value not known yet (a tunnel URL,
		 * a capture) renders as the file's placeholder and re-renders later.
		 */
		async function writeFiles() {
			await phase("dotenv", () => syncConfiguredEnvFile(verbose));
			for (const path of renderGeneratedFiles(ctx, envVars)) {
				if (verbose) ctx.output.log(formatDone(`Generated ${path}`));
			}
		}

		async function runContainerHook(stepSignal = signal) {
			const hook = config.hooks?.afterContainersReady;
			if (!hook || !plan.afterContainersReady) return;
			await phase(
				"container hooks",
				() => callHook(hook, stepSignal),
				stepSignal,
			);
		}

		const seedNow = (force: boolean, stepSignal = signal) =>
			phase(
				"seed",
				() => runSeed({ verbose, productionBuild, signal: stepSignal, force }),
				stepSignal,
			);

		const usesAssignedPorts = () => {
			const selected = { ...plan.earlyServices, ...plan.lateServices };
			const names = Object.keys(composeServicesOf(selected));
			return Object.keys(ctx.assignedPortTargets(names)).length > 0;
		};
		if (
			canOverlapServicesWithApps(config, options, planned) &&
			!usesAssignedPorts()
		) {
			await writeFiles();

			// When `afterPreparation` services require the pre-app seed to finish
			// before they start, run that seed in the background right ahead of
			// them, so service-free apps still start immediately.
			const seedsInBackground =
				config.seed !== undefined &&
				options.seed !== "skip" &&
				!plan.seedAfterApps &&
				!plan.seedOverlaps &&
				plan.seedSelected;
			const seed: PreparedSeed = seedsInBackground
				? { kind: "none" }
				: await prepareSeed(planned, options, seedNow);

			async function prepareBesideApps(bgSignal: AbortSignal): Promise<void> {
				if (verbose) {
					ctx.output.log(formatStep("🐳 Starting containers..."));
				}

				const prepareSteps = (stepSignal: AbortSignal) =>
					runPrepareSteps(plan, { ...options, signal: stepSignal }, true);
				// Started early once the services the migrations need are up.
				let earlySteps: BackgroundTask | undefined;
				const needed = wait ? servicesAheadOfTheRest(plan) : undefined;
				const waitingFor = new Set(needed);
				try {
					await ensureSubset(plan.earlyServices, {
						quiet: true,
						signal: bgSignal,
						onServiceReady:
							needed &&
							((name) => {
								waitingFor.delete(name);
								if (waitingFor.size > 0) return;
								earlySteps ??= startBackgroundTask(prepareSteps, {
									parent: bgSignal,
								});
							}),
					});
				} catch (error) {
					await earlySteps?.interrupt(error);
					throw error;
				}
				await earlySteps?.promise;

				if (verbose) ctx.output.log(formatDone("Containers started"));
				markUp(plan.earlyServices);
				if (!earlySteps) await prepareSteps(bgSignal);
				await runContainerHook(bgSignal);
				if (seedsInBackground) {
					assertSeedSucceeded(await seedNow(false, bgSignal));
				}

				await ensureSubset(plan.lateServices, {
					quiet: true,
					signal: bgSignal,
					noDeps: true,
				});
				markUp(plan.lateServices);
			}

			const servicesReady = startBackgroundTask(
				async (bgSignal) => {
					try {
						await prepareBesideApps(bgSignal);
					} catch (error) {
						await teardownFailedBoot();
						throw error;
					} finally {
						if (pendingBackgroundServices === servicesReady) {
							pendingBackgroundServices = undefined;
						}
					}
				},
				{ parent: signal },
			);
			pendingBackgroundServices = servicesReady;
			return prepared(seed, servicesReady);
		}

		await ensureSubset(plan.earlyServices, { signal });
		markUp(plan.earlyServices);

		// Before migrations, not just before servers: Prisma and friends read
		// `.env` off disk themselves, so a stale port fails the migrate step.
		await writeFiles();
		if (mode === "containers") return prepared({ kind: "none" });

		try {
			await runPrepareSteps(plan, options);
			if (mode === "migrate") return prepared({ kind: "none" });

			await runContainerHook();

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
			const seed = await prepareSeed(planned, options, seedNow);

			// Early jobs already completed. --no-deps prevents Compose from rerunning them.
			await ensureSubset(plan.lateServices, { signal, noDeps: true });
			markUp(plan.lateServices);
			return prepared(seed);
		} catch (error) {
			await teardownFailedBoot();
			throw error;
		}
	}

	/**
	 * The seed's place in this start. A forced seed runs here and hands its
	 * outcome to the caller, who chose to force it; an automatic one that
	 * fails fails the start.
	 */
	async function prepareSeed(
		{ apps, plan }: PlannedStart,
		{ seed: mode, verbose }: StartSettings,
		run: (force: boolean) => Promise<SeedOutcome>,
	): Promise<PreparedSeed> {
		if (mode === "skip") return { kind: "none" };
		// `--seed` refuses this selection before it starts; an automatic seed says why it skips.
		if (plan.seedMissingApps.length > 0 && verbose) {
			ctx.output.log(
				formatWarn(seedSkippedLine(plan.seedMissingApps, Object.keys(apps))),
			);
		}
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
			return { kind: "ran", outcome: await run(true) };
		}

		if (plan.seedOverlaps) return { kind: "overlap" };
		if (!plan.seedSelected) return { kind: "none" };

		const outcome = await run(false);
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
		/** What `work` resolved with; undefined when it failed. */
		async function step<T>(work: () => Promise<T>): Promise<T | undefined> {
			try {
				return await work();
			} catch (error) {
				errors.push(error);
				return undefined;
			}
		}

		function settled(nothingLeft: boolean): boolean {
			if (errors.length > 0) throw errors[0];
			return nothingLeft;
		}

		// Before anything comes down: cancel any overlapping preparation so it
		// releases the project lock, and mute container-loss notices.
		await pendingBackgroundServices?.interrupt(
			new CancelledError("Environment stopped"),
		);
		serviceWatch.stop();

		const { beforeStop, afterServersStop } = config.hooks ?? {};
		if (beforeStop) await step(() => callHook(beforeStop, signal));

		await step(() => stopDevServers(ctx.ownedServerPids));
		for (const name of Object.keys(ctx.ownedServerPids)) {
			delete ctx.ownedServerPids[name];
		}
		if (afterServersStop) await step(() => callHook(afterServersStop, signal));
		await step(() => ctx.closeEgressProxy());
		await step(() => runClaim.releaseApps());

		if (appOnlyRun()) {
			// Another run's containers may still use the block, unless the
			// config has none.
			return settled(Object.keys(services).length === 0);
		}

		// Every stack, not just this run's selection: stop means the environment.
		const stacks = configuredStacks(config);
		const downUnlessKept = () =>
			withProjectLifecycleLock(
				ctx.projectName,
				ctx.root,
				async () => {
					// Read under the lock every start takes before its
					// containers: no run can claim them between this and the
					// teardown.
					const keepers = force ? [] : await otherLiveRuns();
					if (keepers.length > 0) {
						if (verbose) {
							const pids = keepers.map((run) => run.pid).join(", ");
							ctx.output.log(
								formatStep(
									`Kept ${ctx.projectName}'s services: another run uses them (pid ${pids}). stop({ force: true }) tears them down anyway.`,
								),
							);
						}
						return "kept" as const;
					}

					const failures = await downServices(stacks, {
						verbose,
						removeVolumes,
						signal,
					});
					if (failures.length > 0) throw failures[0];
					return "down" as const;
				},
				{ signal },
			);
		const outcome = (await step(downUnlessKept)) ?? "failed";
		const down = outcome === "down";
		if (down) await step(() => recordDown(stacks, removeVolumes));

		// Containers that did not come down, or that another run keeps, stay
		// on record, released, for the next `stop` or the sweep to find.
		await step(() =>
			down
				? runClaim.retireRun({ containersDown: hasCompose })
				: runClaim.releaseRun(),
		);

		if (outcome !== "failed") {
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
 * `seed.beforeApps: false`, or a service-free `seed.afterApps`), no user
 * `beforeServers` hook expects containers up first, and at least one startable
 * app declares no `requiredServices`.
 */
function canOverlapServicesWithApps(
	{ seed, hooks }: LifecycleContext["config"],
	options: StartSettings,
	{ apps, selection, plan }: PlannedStart,
): boolean {
	if (selection.requiredServiceKeys.length === 0) return false;
	if (options.prepare !== "all" || !options.startServers) return false;
	if (options.seed === "force" || hooks?.beforeServers) return false;

	const seedNeedsOnlyApps =
		plan.seedAfterApps !== undefined && seed?.requiredServices?.length === 0;
	const seedHoldsApps =
		seed !== undefined &&
		options.seed !== "skip" &&
		plan.seedSelected &&
		seed.beforeApps !== false &&
		!seedNeedsOnlyApps;
	if (seedHoldsApps) return false;

	return Object.values(apps).some(
		(app) => app.devCommand !== false && !app.requiredServices?.length,
	);
}

/**
 * The services every migration names, when they are ready before the other
 * early ones could be (Postgres before Cube): the migrations need not wait for
 * the rest. Undefined when one names none, or a stack's, or all are needed.
 */
function servicesAheadOfTheRest(
	plan: PreparationPlan,
): ReadonlySet<string> | undefined {
	if (plan.beforeMigrations || plan.migrations.length === 0) return undefined;

	const compose = composeServicesOf(plan.earlyServices);
	const named = plan.migrations.map(
		(migration) => migration.requiredServices ?? [],
	);
	const allNamed = named.every(
		(names) => names.length > 0 && names.every((name) => name in compose),
	);
	const needed = new Set(named.flat());
	const leavesOthers = needed.size < Object.keys(plan.earlyServices).length;
	return allNamed && leavesOthers ? needed : undefined;
}
