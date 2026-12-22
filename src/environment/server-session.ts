import { anySignal } from "hanzio";
import { withSignal } from "../core/deadline";
import {
	type AfterAppsTask,
	loadStartSecrets,
	type StartDevServersOptions,
	startDevServers,
} from "../core/process/dev-servers";
import type { CapturedValue } from "../core/process/output-capture";
import { createReactiveTasks } from "../core/process/reactive-tasks";
import { printStream, RunOutput } from "../core/process/run-output";
import { withScope } from "../core/scope";
import { prefixWidth } from "../core/style";
import { startableApps } from "../planning";
import type {
	AppReadyTools,
	PortAllocationMode,
	ResolvedApp,
	SeedOutcome,
} from "../types";
import type { BackgroundServices } from "./pipeline";
import { assertSeedSucceeded } from "./seed-startup";

/** The hooks around a session's servers. */
type ServerHook = "beforeServers" | "afterServers" | "afterServersStop";

/** Shared lifecycle; callers supply UI, registry and tunnel observers. */
export interface ServerSessionSource {
	root: string;
	ports: Record<string, number>;
	portMode: PortAllocationMode;
	appEnv(name: string): Record<string, string>;
	/** Bounds its own wait. Returns whether the config has the hook. */
	runHook(hook: ServerHook, signal?: AbortSignal): Promise<boolean>;
	/** Integration per-app setup run right before an app spawns (first start or respawn). */
	beforeApp(
		name: string,
		signal?: AbortSignal,
		options?: { readonly respawn?: boolean },
	): Promise<void>;
	/** Integration post-readiness hook for one app, before downstream waves proceed. */
	onAppReady(
		name: string,
		signal: AbortSignal | undefined,
		watch: boolean,
		tools: AppReadyTools,
	): Promise<void>;
	/** Resolves once the apps answer their health checks. */
	waitForHealth(
		apps: Record<string, ResolvedApp>,
		signal?: AbortSignal,
	): Promise<void>;
	recordCapture(
		app: string,
		captured: CapturedValue,
	): Promise<readonly string[]>;
	afterWave(): void;
	/** Builds or tunnel preparation share the seed's cancellation lifetime. */
	prepare(signal: AbortSignal): Promise<void>;
	onSeedReady?(): void;
}

/** The supervisor's options, without what the session or its source decides. */
export type ServerSessionOptions = Omit<
	StartDevServersOptions,
	| "onCapture"
	| "afterAppsTask"
	| "seedSettled"
	| "servicesReady"
	| "portMode"
	| "beforeApp"
	| "onAppReady"
	| "waitForHealth"
> & {
	onCapture?: (app: string, captured: CapturedValue) => void | Promise<void>;
	seed?: (signal: AbortSignal) => Promise<SeedOutcome>;
	/** Post-app seed run once `apps` are ready (`seed.afterApps`). */
	afterAppsSeed?: {
		apps: readonly string[];
		beforeOtherApps: boolean;
		requiresServices?: boolean;
		run: (signal: AbortSignal) => Promise<SeedOutcome>;
	};
	/** Containers and migrations overlapping service-free apps. */
	servicesReady?: BackgroundServices;
	/** Keep an empty session alive for tunnels or remote sharing. */
	stayOpen?: (signal: AbortSignal) => Promise<void>;
};

export async function startServerSession(
	source: ServerSessionSource,
	apps: Record<string, ResolvedApp>,
	options: ServerSessionOptions,
): Promise<Record<string, number>> {
	options.signal?.throwIfAborted();

	return withScope(async (scope) => {
		const { servicesReady, seed: runSeed, afterAppsSeed, stayOpen } = options;
		const joinServices = async (joinSignal: AbortSignal) => {
			if (servicesReady) await withSignal(servicesReady.promise, joinSignal);
		};

		const seed = runSeed
			? scope.fork(
					async (seedSignal) => {
						await joinServices(seedSignal);
						assertSeedSucceeded(await runSeed(seedSignal));
					},
					{ parent: options.signal, abortOnFailure: true },
				)
			: undefined;

		// A failing seed aborts this signal, which stops the secrets, `prepare` and the apps.
		// Composed with `options.signal` because `seed.signal` detaches from its parent once
		// the seed settles, while the session continues until `options.signal` aborts.
		const signal = anySignal(options.signal, seed?.signal);
		const joinSeed = async () => {
			await seed?.promise;
			if (seed) source.onSeedReady?.();
		};

		// A missing required secret refuses before a production build or
		// `beforeServers` runs; `startDevServers` checks again from the cache.
		await loadStartSecrets(
			startableApps(apps, options.productionBuild ?? false),
			source.appEnv,
			{ signal, onWait: (ms) => options.onPhase?.("secrets", ms) },
		);
		await source.prepare(signal);

		if (Object.keys(apps).length === 0 && stayOpen) {
			await joinServices(signal);
			await joinSeed();
			if (afterAppsSeed) {
				assertSeedSucceeded(await afterAppsSeed.run(signal));
				if (!afterAppsSeed.beforeOtherApps) source.onSeedReady?.();
			}
			return withScope(async (holdScope) => {
				const taskNames = options.reactiveTasks
					? Object.keys(options.reactiveTasks.tasks)
					: [];
				const ownOutput =
					taskNames.length > 0 && !options.output
						? new RunOutput({ terminals: "pipe" })
						: undefined;
				if (ownOutput) {
					// Registered before `ownOutput` so final flushed lines print before unsubscribing.
					holdScope.use(
						printStream(ownOutput, { width: prefixWidth(taskNames) }),
						(stopPrint) => stopPrint(),
					);
					holdScope.use(ownOutput, async (owned) => {
						await owned.close();
						owned.dispose();
					});
				}
				const holdController = new AbortController();
				const taskOutput = options.output ?? ownOutput;
				const reactive =
					taskOutput &&
					createReactiveTasks(options.reactiveTasks, {
						root: source.root,
						output: taskOutput,
						signal: anySignal(signal, holdController.signal),
						watch: options.watch,
						unsetEnv: options.unsetEnv,
					});
				if (reactive) {
					holdScope.use(reactive, (runner) => runner.stop());
					taskOutput.controls = {
						restart: (name) =>
							Promise.resolve(reactive.trigger(name, "requested")),
						stop: (name) => reactive.cancel(name),
					};
					reactive.arm();
				}
				// Registered last so abort lands first, before awaiting `reactive.stop()`.
				holdScope.defer(() => holdController.abort());

				await options.onReady?.(signal);
				await stayOpen(signal);
				return {};
			});
		}

		// Run ephemeral cleanup when a supervised session ends or startup fails
		// (even if `beforeServers` threw partway after writing temporary files).
		// Handed-off library `start()` calls run `afterServersStop` inside `stop()`.
		scope.defer(async (exit) => {
			if (options.waitForExit || !exit.ok) {
				await source.runHook("afterServersStop").catch(() => {});
			}
		});

		const beforeHookRan = await source.runHook("beforeServers", signal);
		const freshPortOwners =
			!beforeHookRan && !options.productionBuild
				? options.initialPortOwners
				: undefined;
		const afterAppsTask: AfterAppsTask | undefined = afterAppsSeed
			? {
					label: "seed",
					apps: afterAppsSeed.apps,
					beforeOtherApps: afterAppsSeed.beforeOtherApps,
					run: async (taskSignal) => {
						if (afterAppsSeed.requiresServices !== false) {
							await joinServices(taskSignal);
						}
						assertSeedSucceeded(await afterAppsSeed.run(taskSignal));
					},
				}
			: undefined;

		return startDevServers(apps, source.root, source.appEnv, source.ports, {
			...options,
			portMode: source.portMode,
			initialPortOwners: freshPortOwners,
			signal,
			afterAppsTask,
			seedSettled: seed?.promise,
			servicesReady: servicesReady?.promise,
			beforeApp: source.beforeApp,
			onAppReady: source.onAppReady,
			waitForHealth: source.waitForHealth,
			onReady: async (readySignal) => {
				await joinSeed();
				if (afterAppsSeed && !afterAppsSeed.beforeOtherApps) {
					source.onSeedReady?.();
				}
				await source.runHook("afterServers", readySignal);
				await options.onReady?.(readySignal);
			},
			onAfterWave1: async (waveSignal) => {
				await options.onAfterWave1?.(waveSignal);
				source.afterWave();
			},
			onCapture: async (app, captured) => {
				const changed = await source.recordCapture(app, captured);
				await options.onCapture?.(app, captured);
				return changed;
			},
		});
	});
}
