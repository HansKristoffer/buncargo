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

/** Shared lifecycle; callers supply UI, registry and tunnel observers. */
export interface ServerSessionSource {
	root: string;
	ports: Record<string, number>;
	portMode?: PortAllocationMode;
	appEnv(name: string): Record<string, string>;
	/** `beforeServers`/`afterServers`/`afterServersStop`; bounds its own wait. Returns whether a hook ran. */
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
	/** Resolves once the apps answer their health checks. */
	waitForHealth(
		apps: Record<string, ResolvedApp>,
		signal?: AbortSignal,
	): Promise<void>;
	recordCapture(
		app: string,
		captured: CapturedValue,
	): Promise<readonly string[]>;
	afterWave?(): void;
	/** Builds or tunnel preparation share the seed's cancellation lifetime. */
	prepare?(signal: AbortSignal): Promise<void>;
	onSeedReady?(): void;
}

type ServerSessionOptions = Omit<
	StartDevServersOptions,
	"onCapture" | "afterAppsTask" | "seedSettled" | "servicesReady"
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

	const { servicesReady, seed: runSeed } = options;
	const seed = runSeed
		? startSeedTask(async (seedSignal) => {
				if (servicesReady) {
					await withSignal(servicesReady.promise, seedSignal);
				}
				return runSeed(seedSignal);
			}, options.signal)
		: undefined;

	// A failing seed aborts this signal, which stops the secrets, `prepare` and the apps.
	const signal = seed?.signal ?? options.signal ?? new AbortController().signal;
	const joinSeed = async () => {
		await seed?.ready;
		if (seed) source.onSeedReady?.();
	};
	let serversStarted = false;

	try {
		// A missing required secret refuses before a production build or
		// `beforeServers` runs; `startDevServers` checks again from the cache.
		await loadStartSecrets(
			startableApps(apps, options.productionBuild ?? false),
			source.appEnv,
			{ signal, onWait: (ms) => options.onPhase?.("secrets", ms) },
		);
		await source.prepare?.(signal);

		if (Object.keys(apps).length === 0 && options.stayOpen) {
			if (servicesReady) {
				await withSignal(servicesReady.promise, signal);
			}
			await joinSeed();
			if (options.afterAppsSeed) {
				assertSeedSucceeded(await options.afterAppsSeed.run(signal));
				if (!options.afterAppsSeed.beforeOtherApps) source.onSeedReady?.();
			}
			const taskNames = options.reactiveTasks
				? Object.keys(options.reactiveTasks.tasks)
				: [];
			const holdController = new AbortController();
			const ownOutput =
				taskNames.length > 0 && !options.output
					? new RunOutput({ terminals: "pipe" })
					: undefined;
			const stopPrint =
				ownOutput && printStream(ownOutput, { width: prefixWidth(taskNames) });
			const taskOutput = options.output ?? ownOutput;
			const reactive =
				taskOutput &&
				createReactiveTasks(options.reactiveTasks, {
					root: source.root,
					apps,
					output: taskOutput,
					signal: anySignal(signal, holdController.signal),
					watch: options.watch,
					unsetEnv: options.unsetEnv,
					shutdownGraceMs: options.shutdownGraceMs,
				});
			if (reactive) {
				taskOutput.controls = {
					restart: (name) =>
						Promise.resolve(reactive.trigger(name, "requested")),
					stop: (name) => reactive.cancel(name),
				};
				reactive.arm();
			}
			try {
				await options.onReady?.(signal);
				serversStarted = true;
				await options.stayOpen(signal);
				return {};
			} finally {
				holdController.abort();
				await reactive?.stop();
				if (ownOutput) {
					await ownOutput.close();
					ownOutput.dispose();
					stopPrint?.();
				}
			}
		}

		try {
			const beforeHookRan = await source.runHook("before", signal);
			const freshPortOwners =
				!beforeHookRan && !options.productionBuild
					? options.initialPortOwners
					: undefined;
			const {
				afterAppsSeed,
				servicesReady: _bgServices,
				...devServerOptions
			} = options;
			const afterAppsTask: AfterAppsTask | undefined = afterAppsSeed
				? {
						label: "seed",
						apps: afterAppsSeed.apps,
						beforeOtherApps: afterAppsSeed.beforeOtherApps,
						run: async (taskSignal) => {
							if (servicesReady && afterAppsSeed.requiresServices !== false) {
								await withSignal(servicesReady.promise, taskSignal);
							}
							assertSeedSucceeded(await afterAppsSeed.run(taskSignal));
						},
					}
				: undefined;
			const pids = await startDevServers(
				apps,
				source.root,
				source.appEnv,
				source.ports,
				{
					...devServerOptions,
					portMode: source.portMode ?? devServerOptions.portMode,
					initialPortOwners: freshPortOwners,
					signal,
					afterAppsTask,
					seedSettled: seed?.ready,
					servicesReady: servicesReady?.promise,
					beforeApp: source.beforeApp,
					onAppReady: async (name, appSignal, watch, tools) => {
						await source.onAppReady?.(name, appSignal, watch, tools);
						await options.onAppReady?.(name, appSignal, watch, tools);
					},
					waitForHealth: async (wave, signal) => {
						await source.waitForHealth(wave, signal);
						await options.waitForHealth?.(wave, signal);
					},
					onReady: async (signal) => {
						await joinSeed();
						if (afterAppsSeed && !afterAppsSeed.beforeOtherApps) {
							source.onSeedReady?.();
						}
						await source.runHook("after", signal);
						await options.onReady?.(signal);
					},
					onAfterWave1: async (signal) => {
						await options.onAfterWave1?.(signal);
						source.afterWave?.();
					},
					onCapture: async (app, captured) => {
						const changed = await source.recordCapture(app, captured);
						await options.onCapture?.(app, captured);
						return changed;
					},
				},
			);
			serversStarted = true;
			return pids;
		} finally {
			// Run ephemeral cleanup when a supervised session ends or startup fails
			// (even if `beforeServers` threw partway after writing temporary files).
			// Handed-off library `start()` calls run `afterServersStop` inside `stop()`.
			if (options.waitForExit || !serversStarted) {
				await source.runHook("afterStop").catch(() => {});
			}
		}
	} finally {
		// A start that failed stops a seed or background services still running
		// and waits for them to end; a start that succeeded has joined them already.
		seed?.cancel();
		if (seed) await Promise.allSettled([seed.ready]);
		if (!serversStarted && servicesReady) {
			servicesReady.cancel();
			await servicesReady.settled();
		}
	}
}

/** The session owns cancellation and draining; successful startup hands off apps. */
function startSeedTask(
	run: (signal: AbortSignal) => Promise<SeedOutcome>,
	parent?: AbortSignal,
) {
	const controller = new AbortController();
	const signal = anySignal(parent, controller.signal);
	let settled = false;
	const ready = Promise.resolve()
		.then(() => run(signal))
		.then(assertSeedSucceeded)
		.catch((error) => {
			controller.abort(error);
			throw error;
		})
		.finally(() => {
			settled = true;
		});
	void ready.catch(() => {});
	return {
		ready,
		signal,
		cancel: (error?: unknown) => {
			if (!settled) controller.abort(error);
		},
	};
}
