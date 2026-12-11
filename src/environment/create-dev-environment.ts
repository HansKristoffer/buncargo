import { assertValidConfig } from "../config";
import {
	applyIntegrations,
	applyProfileIntegrations,
} from "../config/integrations";
import { activeProfileName, resolveConfig } from "../config/resolve";
import { validateProfileAppRefs } from "../config/validation/references";
import { SERVICE_WATCH_INTERVAL_MS } from "../container-runtime";
import { labelledCaptures } from "../core/captured-values";
import { withDeadline } from "../core/deadline";
import { waitForDevServers, waitForServer } from "../core/network";
import { findMonorepoRoot } from "../core/ports";
import { resolvePrimaryApp } from "../core/primary-app";
import {
	applyInfisicalProjectConfig,
	readInfisicalProjectId,
} from "../core/secrets/index";
import { createPrismaRunner } from "../prisma";
import type {
	AppConfig,
	AppEnvVars,
	ComputedEnvVars,
	DevConfig,
	DevEnvironment,
	EnvValues,
	LinkConfig,
	PrismaRunner,
	ResolvedDevConfig,
	ServiceConfig,
	SuffixedEnvironmentOptions,
} from "../types";
import { createCaptureRecorder } from "./captures";
import { explainMissingContainers, withLossNotice } from "./container-loss";
import { type AnyApps, type AnyServices, createDevEnvContext } from "./context";
import { createEnvVarsApi } from "./env-vars";
import { renderGeneratedFiles } from "./generated-files";
import { registerInternals } from "./internals";
import { createLifecycleApi } from "./lifecycle";
import { LifecycleCoordinator } from "./lifecycle-coordinator";
import { createAppPipeline } from "./pipeline";
import { createRunClaimApi, type RunEntryExtras } from "./run-claim";
import { createServerHookRunner, createServersApi } from "./servers";
import { createServiceWatch } from "./service-watch";

type EnvironmentOptions = {
	suffix?: string;
	containerRuntime?: string;
	root?: string;
	/** True when loaded from an external config (outside `root`). */
	externalConfig?: boolean;
	/** Active profile name (`profiles.<name>`), applying its `env` and `secrets` overrides. */
	profile?: string;
	/** Explicit app selection (`buncargo dev <app>...`), overriding `profiles.default.apps` for `activeApps`. */
	onlyApps?: readonly string[];
} & SuffixedEnvironmentOptions;

/**
 * Create a dev environment from a configuration.
 *
 * @example
 * ```typescript
 * import { defineDevConfig } from 'buncargo'
 * import { createDevEnvironment } from 'buncargo/api'
 *
 * const config = defineDevConfig({
 *   projectPrefix: 'myapp',
 *   services: { postgres: { port: 5432 } },
 *   apps: { api: { port: 3000, devCommand: 'bun run dev' } }
 * })
 *
 * export const dev = createDevEnvironment(config)
 *
 * // Usage
 * await dev.start()
 * ```
 */
export function createDevEnvironment<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
	TEnv extends EnvValues = EnvValues,
	TLinks extends Record<string, LinkConfig> = Record<never, never>,
>(
	config: DevConfig<TServices, TApps, TEnv, TLinks>,
	options: EnvironmentOptions = {},
): DevEnvironment<TServices, TApps, TEnv, TLinks> {
	// The typed view, applied once: everything below reads the config with
	// its keys unknown, and builds the same object either way.
	return createEnvironment(
		config as DevConfig<AnyServices, AnyApps>,
		options,
	) as unknown as DevEnvironment<TServices, TApps, TEnv, TLinks>;
}

interface PreparedConfig {
	root: string;
	external: boolean | undefined;
	/** `.infisical.json`'s project id, read at most once per checkout. */
	projectId: () => string | undefined;
	withProjectSecrets: DevConfig<AnyServices, AnyApps>;
	baseApplied: DevConfig<AnyServices, AnyApps>;
}

function prepareBaseConfig(
	config: DevConfig<AnyServices, AnyApps>,
	root: string,
	external?: boolean,
): PreparedConfig {
	// Read only when the config or its integrations declare secrets.
	let projectId: string | null | undefined;
	const getProjectId = (): string | undefined => {
		if (projectId === undefined) {
			projectId = readInfisicalProjectId(root) ?? null;
		}
		return projectId ?? undefined;
	};
	const applyProjectSecrets = (target: DevConfig<AnyServices, AnyApps>) =>
		applyInfisicalProjectConfig(target, getProjectId);
	const withProjectSecrets = applyProjectSecrets(config);
	const integrated = applyIntegrations(withProjectSecrets, { root, external });
	const baseApplied =
		integrated === withProjectSecrets
			? withProjectSecrets
			: applyProjectSecrets(integrated);
	assertValidConfig(baseApplied);
	return {
		root,
		external,
		projectId: getProjectId,
		withProjectSecrets,
		baseApplied,
	};
}

function createEnvironment(
	config: DevConfig<AnyServices, AnyApps>,
	options: EnvironmentOptions,
	preparedBase?: PreparedConfig,
	preResolved?: { profile?: string; resolved: ResolvedDevConfig },
): DevEnvironment<AnyServices, AnyApps> {
	const root = preparedBase?.root ?? options.root ?? findMonorepoRoot();
	const external = preparedBase?.external ?? options.externalConfig;
	const prepared = preparedBase ?? prepareBaseConfig(config, root, external);
	const profileName = activeProfileName(config.profiles, options.profile);

	let resolved: ResolvedDevConfig;
	if (preResolved && preResolved.profile === profileName) {
		resolved = preResolved.resolved;
	} else {
		const profileOverride = profileName
			? config.profiles?.[profileName]
			: undefined;
		let applied = prepared.baseApplied;
		if (profileName && profileOverride?.integrations !== undefined) {
			const integrated = applyProfileIntegrations(prepared.withProjectSecrets, {
				root,
				profile: profileName,
				external,
			});
			applied = applyInfisicalProjectConfig(integrated, prepared.projectId);
			// Every profile was validated against the base config's
			// integrations in `prepareBaseConfig`. Held to this profile's
			// instead (none, under `integrations: false`), the other profiles'
			// apps, tasks and integration options would name what it dropped;
			// this profile's own are checked against them just below.
			const { profiles: _validatedAgainstBase, ...withoutProfiles } = applied;
			assertValidConfig(withoutProfiles);
			const profileErrors: string[] = [];
			validateProfileAppRefs(
				profileName,
				profileOverride,
				applied,
				profileErrors,
			);
			if (profileErrors.length > 0) {
				throw new Error(
					`Invalid dev config:\n${profileErrors.map((e) => `  - ${e}`).join("\n")}`,
				);
			}
		}

		resolved = resolveConfig(applied, {
			profile: options.profile,
			onlyApps: options.onlyApps,
		});
	}

	const ctx = createDevEnvContext(resolved, { ...options, root });
	const envVars = createEnvVarsApi(ctx);
	// The entry an app run publishes is built from the environment itself.
	const extras = {
		profile: profileName,
		exportedEnv: envVars.exportedEnv,
	} satisfies RunEntryExtras;
	const runClaim = createRunClaimApi(ctx, extras, () => ({
		sessionId: env.sessionId,
		containerRuntime: ctx.hasSelectedServices
			? env.containerRuntime
			: undefined,
		containerRuntimeBinary: ctx.hasSelectedServices
			? env.containerRuntimeBinary
			: undefined,
		projectPrefix: env.projectPrefix,
		projectName: env.projectName,
		...extras,
		projectSuffix: ctx.projectSuffix,
		root: env.root,
		isWorktree: env.isWorktree,
		portMode: env.portMode,
		ports: env.ports,
		urls: env.urls,
		loopbackUrls: env.loopbackUrls,
		publicUrls: env.publicUrls,
		services: env.services,
		integrations: env.integrations,
		workspaceId: env.workspaceId,
		details: env.details,
		hosts: env.hosts,
		resolvePrimaryApp: env.resolvePrimaryApp,
	}));
	const coordinator = new LifecycleCoordinator();
	const serviceWatch = createServiceWatch(
		ctx,
		runClaim.sessionId,
		SERVICE_WATCH_INTERVAL_MS,
	);
	const recordCapture = createCaptureRecorder(ctx, envVars);
	const renderFiles = () => renderGeneratedFiles(ctx, envVars);
	const appPipeline = createAppPipeline({
		root: ctx.root,
		ports: ctx.ports,
		portMode: () => ctx.portMode,
		projectName: ctx.projectName,
		unsetEnv: resolved.unsetEnv,
		egressGuard: resolved.egressGuard,
		linksConfig: resolved.links,
		allApps: ctx.apps,
		seedCommand: resolved.seed?.command,
		tasks: resolved.tasks,
		hasGeneratedFiles: (resolved.generatedFiles?.length ?? 0) > 0,
		hasActiveEgressProxy: () => ctx.egressProxyUrl !== undefined,
		egressProxy: () => ctx.egressProxy,
		setEgressProxy: ctx.setEgressProxy,
		primeGuardedNodeVersion: envVars.primeGuardedNodeVersion,
		runtime: () => ctx.runtime,
		appEnv: (name, production) => envVars.buildAppEnvVars(name, production),
		buildTaskEnv: envVars.buildTaskEnv,
		runHook: createServerHookRunner(ctx, envVars),
		beforeApp: async (name, signal, hookOptions) => {
			for (const integration of resolved.integrations ?? []) {
				const hook = integration.beforeApp;
				if (!hook) continue;
				await withDeadline(
					async (hookSignal) => {
						await hook(name, envVars.getHookContext(hookSignal), hookOptions);
					},
					600_000,
					signal,
				);
			}
		},
		onAppReady: async (name, signal, watch, tools) => {
			const appConfig = ctx.apps[name];
			if (!appConfig) return;
			for (const integration of resolved.integrations ?? []) {
				await integration.onAppReady?.({
					name,
					config: appConfig,
					port: ctx.ports[name],
					ports: ctx.ports,
					urls: ctx.urls,
					loopbackUrls: ctx.loopbackUrls,
					root: ctx.root,
					workspaceId: ctx.workspaceId,
					...(ctx.activeApps !== undefined
						? { activeApps: ctx.activeApps }
						: {}),
					signal,
					watch,
					step: tools.step,
					restart: tools.restart,
				});
			}
		},
		waitForHealth: (apps, productionBuild, signal) =>
			withLossNotice(missingContainers, () =>
				waitForDevServers(apps, ctx.ports, {
					verbose: false,
					logReady: false,
					productionBuild,
					signal,
				}),
			),
		recordCapture,
		renderGeneratedFiles: renderFiles,
		runSeed: (options) => lifecycle.runSeed(options),
		claim: runClaim,
		ensureWatchdog: () => lifecycle.ensureWatchdog(),
		ownedServerPids: ctx.ownedServerPids,
	});
	const lifecycle = createLifecycleApi(
		ctx,
		envVars,
		runClaim,
		coordinator,
		serviceWatch,
		appPipeline,
	);
	const servers = createServersApi(ctx, appPipeline);
	const createdAt = Date.now();
	const missingContainers = () =>
		explainMissingContainers(ctx, runClaim.claimedAt ?? createdAt);

	const env: DevEnvironment<AnyServices, AnyApps> = {
		// Configuration access
		projectName: ctx.projectName,
		projectPrefix: resolved.projectPrefix,
		ports: ctx.ports,
		urls: ctx.urls,
		loopbackUrls: ctx.loopbackUrls,
		publicUrls: ctx.publicUrls,
		get links() {
			return ctx.links;
		},
		workspaceId: ctx.workspaceId,
		services: ctx.services,
		apps: ctx.apps,
		prepareStartAsync: ctx.prepareStartAsync,
		get portOffset() {
			return ctx.portOffset;
		},
		get portMode() {
			return ctx.portMode;
		},
		get portOffsetProvenance() {
			return ctx.portOffsetProvenance;
		},
		isWorktree: ctx.worktree,
		worktreeIsolation: resolved.options?.worktreeIsolation !== false,
		localIp: ctx.localIp,
		get projectNode() {
			return ctx.projectNode;
		},
		root: ctx.root,
		composeFile: ctx.composeFile,
		get containerRuntime() {
			return ctx.runtime.name;
		},
		get containerRuntimeBinary() {
			return ctx.runtimeBinary;
		},
		hosts: ctx.hosts,
		secrets: resolved.secrets,
		integrations: resolved.integrations,
		generatedFiles: resolved.generatedFiles,
		checkoutFiles: resolved.options?.checkoutFiles,
		captured: ctx.captured,
		details: () =>
			Object.assign(
				labelledCaptures(resolved.apps ?? {}, ctx.captured),
				...(resolved.integrations ?? []).map((integration) =>
					integration.describe?.(envVars.getHookContext()),
				),
			),
		profiles: resolved.profiles,
		onAppFailure: resolved.options?.onAppFailure,

		// Container management
		start: lifecycle.start,
		stop: lifecycle.stop,
		withServices: lifecycle.withServices,
		isRunning: lifecycle.isRunning,
		explainMissingContainers: missingContainers,
		runSeed: lifecycle.runSeed,

		resolvePrimaryApp: (selected) =>
			resolvePrimaryApp({
				apps: ctx.apps,
				options: resolved.options,
				selected,
			}),

		// Server management
		startServers: (options = {}) =>
			withLossNotice(missingContainers, () =>
				coordinator.start(
					(signal) => servers.startServersOnly({ ...options, signal }),
					options.signal,
					(pids) => Object.keys(pids).length > 0,
				),
			),
		waitForServers: (options = {}) =>
			withLossNotice(missingContainers, () =>
				servers.waitForServersReady(options),
			),

		// Utilities
		// Every computed name is set, which the env's record type cannot say.
		buildEnvVars: (production) =>
			envVars.buildEnvVars(production) as ComputedEnvVars<AnyServices, AnyApps>,
		buildAppEnvVars: <TName extends string>(
			name: TName,
			production?: boolean,
		) =>
			envVars.buildAppEnvVars(name, production) as AppEnvVars<
				AnyServices,
				AnyApps,
				EnvValues,
				TName
			>,
		buildEnvFingerprint: envVars.buildEnvFingerprint,
		setPublicUrls: ctx.setPublicUrls,
		clearPublicUrls: ctx.clearPublicUrls,
		exec: envVars.exec,
		waitForServer: async (url, timeout) => {
			await waitForServer(url, { timeout });
		},
		logInfo: ctx.logInfo,
		openPublicTunnels: servers.openPublicTunnels,

		// Run claim / watchdog
		sessionId: runClaim.sessionId,
		claimRun: async (claimOptions) => {
			await runClaim.claimRun(claimOptions);
			// Claimed again, the containers are this run's news again.
			serviceWatch.resume();
		},
		releaseRun: () => {
			// Released containers are the idle hold's: whatever stops them next
			// is no news for this run, until it claims them again.
			serviceWatch.suspend();
			return runClaim.releaseRun();
		},
		ensureWatchdog: runClaim.ensureWatchdog,

		// Prisma (created below if configured)
		prisma: undefined,

		// Advanced
		withSuffix: (newSuffix, suffixed) =>
			createEnvironment(
				config,
				{
					...options,
					suffix: newSuffix,
					data: suffixed?.data,
					ports: suffixed?.ports,
				},
				prepared,
				{ profile: profileName, resolved },
			),
	};

	registerInternals(env, {
		prepare: lifecycle.prepare,
		secretsSession: lifecycle.secretsSession,
		teardownFailedBoot: lifecycle.teardownFailedBoot,
		claimApps: appPipeline.claimApps,
		spawn: appPipeline.spawn,
		seedWithPrerequisites: appPipeline.seedWithPrerequisites,
		notify: serviceWatch.report,
		reportTo: (output) => {
			ctx.output = output;
		},
		renderGeneratedFiles: renderFiles,
		recordCapture,
		config: resolved,
		activeProfile: profileName,
		withProfile: (profile) =>
			createEnvironment(
				config,
				{ ...options, profile, onlyApps: undefined },
				prepared,
			),
		withOnlyApps: (onlyApps) =>
			createEnvironment(config, { ...options, onlyApps }, prepared),
		startTaskEgressGuard: envVars.startTaskEgressGuard,
		get activeApps() {
			return ctx.activeApps;
		},
		inspectLinks: ctx.inspectLinks,
		exportedEnv: envVars.exportedEnv,
		setNamedHostsActive: ctx.setNamedHostsActive,
		adoptLivePorts: ctx.adoptLivePorts,
		ensureComposeFile: ctx.ensureComposeFile,
		composeModel: ctx.composeModel,
		planPortOffset: ctx.planPortOffset,
	});

	if (resolved.prisma) {
		(env as { prisma: PrismaRunner }).prisma = createPrismaRunner(
			env,
			resolved.prisma,
			(computed) => envVars.resolveSecrets(undefined, { computed }),
			// An allocation already made stands: probing again would move the
			// block under the run that made it and replace its selection.
			(service) =>
				ctx.selection
					? Promise.resolve()
					: ctx.prepareStartAsync(undefined, [service]),
			lifecycle.readied,
			ctx,
		);
	}

	return env;
}
