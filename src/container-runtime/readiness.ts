import { anySignal, isOneOf } from "hanzio";
import {
	abortableSleep,
	type Backoff,
	DeadlineExceededError,
	exponentialBackoff,
	remainingTime,
	withDeadline,
} from "../core/deadline";
import { recordStartupMetric } from "../core/startup-metrics";
import {
	formatDone,
	formatWait,
	SLOW_STEP_MS,
	scheduleLog,
} from "../core/style";
import type {
	BuiltInHealthCheck,
	HealthCheckFn,
	ResolvedService,
} from "../types";
import { isContainerServing, startupVerdict } from "./container-state";
import { diagnoseService, readServiceContainer } from "./containers";
import { createBuiltInHealthCheck } from "./health-checks";
import type {
	ContainerRuntimeAdapter,
	RuntimeContainer,
	ServiceDiagnosis,
	ServiceDiagnosisRequest,
} from "./types";

const READINESS_BACKOFF = exponentialBackoff({ initialMs: 20, maxMs: 200 });

type ReadinessRuntime = Pick<
	ContainerRuntimeAdapter,
	"displayName" | "capabilities" | "containers" | "logs" | "exec"
>;

export interface WaitForServiceOptions {
	verbose?: boolean;
	signal?: AbortSignal;
	runtime: ReadinessRuntime;
	projectName: string;
	root?: string;
}

/**
 * How often, in poll attempts, a probed service's poll asks the runtime
 * whether the container is still alive. Every attempt would mean a listing
 * four times a second for a question that only changes once.
 */
const STATE_CHECK_EVERY_ATTEMPTS = 8;

/** How long one look at a container may take, its last output included. */
const LOOK_TIMEOUT_MS = 2000;

/**
 * How one service proves it is ready, decided from its config alone.
 *
 * - `runtimeHealth`: the runtime already ran this probe and it passed.
 * - `completion`: a job, ready when its container exits 0.
 * - `process`: no port to probe, ready while its container runs.
 * - `none`: nothing configured to wait for.
 * - `probe` and `custom`: a built-in or the config's own check on the port.
 */
export type ReadinessPlan =
	| { kind: "runtimeHealth" }
	| { kind: "completion" }
	| { kind: "process" }
	| { kind: "none" }
	| { kind: "probe"; probe: BuiltInHealthCheck; port: number }
	| { kind: "custom"; check: HealthCheckFn; port: number };

export function readinessPlan(
	config: ResolvedService,
	port: number | undefined,
	runtimeHealthy?: boolean,
): ReadinessPlan {
	if (runtimeAnsweredReadiness(config, runtimeHealthy)) {
		return { kind: "runtimeHealth" };
	}
	if (config.kind === "job") return { kind: "completion" };
	if (port === undefined) return { kind: "process" };

	const check = config.healthCheck;
	if (check === false) return { kind: "none" };

	return typeof check === "function"
		? { kind: "custom", check, port }
		: { kind: "probe", probe: check, port };
}

/** One service's wait, as {@link pollUntilReady} runs it. */
interface ReadinessWait {
	/** The key the user wrote in dev.config. */
	serviceName: string;
	runtime: ReadinessRuntime;
	/** Its container, as the runtime knows it. */
	target: Pick<ServiceDiagnosisRequest, "projectName" | "serviceName" | "root">;
	/** What is asked, for a wait that runs out: `tcp probe on port 5433`. */
	probe: string;
	/** Read the container's state every tick rather than every few. */
	everyTick: boolean;
	check: (
		container: RuntimeContainer | undefined,
		signal?: AbortSignal,
	) => Promise<boolean>;
	timeoutMs: number;
	backoff: Backoff;
	signal?: AbortSignal;
}

/**
 * The container's state and recent output. Never throws: a diagnosis that
 * fails must not break the poll it decorates.
 */
function diagnose(
	{ runtime, target }: Pick<ReadinessWait, "runtime" | "target">,
	signal?: AbortSignal,
): Promise<ServiceDiagnosis | undefined> {
	return diagnoseService(runtime, {
		...target,
		signal,
		timeoutMs: LOOK_TIMEOUT_MS,
	});
}

/** What the listing alone says of a container that could not be diagnosed. */
function listedDiagnosis(container: RuntimeContainer): ServiceDiagnosis {
	const { runtimeState, exitCode } = container;
	return { state: runtimeState, exitCode, logTail: "" };
}

function withLogTail(message: string, logTail = ""): string {
	const tail = logTail.trim();
	if (!tail) {
		return message;
	}

	const indented = tail
		.split("\n")
		.map((line) => `    ${line}`)
		.join("\n");
	return `${message}\n  Last output from the container:\n${indented}`;
}

/**
 * The one poll loop every plan runs.
 *
 * A plan that is decided by the container's state (`completion`, `process`)
 * reads the listing every tick; a probed one reads it every few ticks to
 * catch a container that died. Either way the logs are fetched once, when
 * the wait fails, rather than with every reading.
 */
async function pollUntilReady(wait: ReadinessWait): Promise<void> {
	const { serviceName, runtime, target, everyTick, timeoutMs, signal } = wait;
	let lastSeen: RuntimeContainer | undefined;
	let restartsInARow = 0;

	const deadline = performance.now() + timeoutMs;

	for (let i = 0; remainingTime(deadline) > 0; i++) {
		if (i > 0) {
			recordStartupMetric("healthRetries");
		}
		signal?.throwIfAborted();

		// A listing that fails says nothing about the container: the poll goes on.
		const looks = everyTick || (i > 0 && i % STATE_CHECK_EVERY_ATTEMPTS === 0);
		const container = looks
			? await readServiceContainer(
					runtime,
					{ ...target, signal },
					Math.min(performance.now() + LOOK_TIMEOUT_MS, deadline),
				).catch(() => undefined)
			: undefined;
		lastSeen = container ?? lastSeen;

		let ready = false;
		try {
			ready = await withDeadline(
				(probeSignal) => wait.check(container, probeSignal),
				remainingTime(deadline),
				signal,
			);
		} catch (error) {
			signal?.throwIfAborted();
			if (error instanceof DeadlineExceededError) {
				break;
			}

			if (remainingTime(deadline) > 0) {
				throw error;
			}
		}

		if (ready) return;

		if (container) {
			// In a row: a service that exits while its dependency comes up, then
			// runs, is a restart policy doing its job, not a crash loop. Counted
			// only on the slower cadence: two readings a tick apart are usually
			// the same restart.
			const restarting = !everyTick && container.state === "restarting";
			restartsInARow = restarting ? restartsInARow + 1 : 0;
			const verdict = startupVerdict(container.state, restartsInARow);

			if (verdict !== "pending") {
				const { state, exitCode, logTail } =
					(await diagnose(wait, signal)) ?? listedDiagnosis(container);
				const exit = exitCode === undefined ? "" : ` (exit code ${exitCode})`;
				const reported = `${runtime.displayName} reports state "${state}"${exit}`;

				let problem: string;
				if (verdict === "crash-loop") {
					problem = `Service ${serviceName} keeps crashing while starting up: ${reported} again and again.`;
				} else if (everyTick) {
					problem = `Service ${serviceName} stopped in state ${state} (exit code ${exitCode ?? "unknown"})`;
				} else {
					problem = `Service ${serviceName} stopped while starting up: ${reported}.`;
				}

				throw new Error(withLogTail(problem, logTail));
			}
		}

		await abortableSleep(
			Math.min(wait.backoff(i), remainingTime(deadline)),
			signal,
		);
	}

	signal?.throwIfAborted();
	// One last look, on its own small budget: the state of a container that
	// died in the final seconds is the whole explanation.
	const final =
		(await diagnose(wait, signal)) ?? (lastSeen && listedDiagnosis(lastSeen));

	const seconds = timeoutMs / 1000;
	const state = final
		? ` Container state: ${final.state}.`
		: " No container was found for it.";
	const message = `Service ${serviceName} did not become ready within ${seconds}s (${runtime.displayName}, ${wait.probe}).${state}`;
	throw new Error(withLogTail(message, final?.logTail));
}

/** Wait for a service to be healthy, polling with exponential backoff (20 ms → 200 ms). */
export async function waitForService(
	serviceName: string,
	config: ResolvedService,
	port: number | undefined,
	options: WaitForServiceOptions,
	/** The runtime's own healthcheck verdict, when it reported one. */
	runtimeHealthy?: boolean,
): Promise<void> {
	await pollServiceReadiness(
		serviceName,
		config,
		port,
		{ ...options, backoff: READINESS_BACKOFF },
		runtimeHealthy,
	);
}

/** {@link waitForService}, waiting `backoff` between polls. */
export async function pollServiceReadiness(
	serviceName: string,
	config: ResolvedService,
	port: number | undefined,
	options: WaitForServiceOptions & { backoff: Backoff },
	runtimeHealthy?: boolean,
): Promise<void> {
	const plan = readinessPlan(config, port, runtimeHealthy);
	if (plan.kind === "none" || plan.kind === "runtimeHealth") return;

	const { runtime, projectName, root } = options;
	const wait = {
		serviceName,
		runtime,
		target: { projectName, serviceName: config.serviceName, root },
		timeoutMs: config.healthTimeout,
		backoff: options.backoff,
		signal: options.signal,
	};

	if (plan.kind === "completion" || plan.kind === "process") {
		await pollUntilReady({
			...wait,
			probe: `${plan.kind} probe`,
			everyTick: true,
			check: async (container, signal) => {
				if (!container) return false;
				if (plan.kind === "process") return isContainerServing(container.state);

				const succeeded =
					container.state === "stopped" && container.exitCode === 0;
				if (succeeded && options.verbose) {
					const completed = formatDone(`Job ${serviceName} completed`);
					const diagnosis = await diagnose(wait, signal);
					console.log(withLogTail(completed, diagnosis?.logTail));
				}
				return succeeded;
			},
		});
		return;
	}

	const check =
		plan.kind === "custom"
			? plan.check
			: createBuiltInHealthCheck(plan.probe, config.serviceName, {
					runtime,
					projectName,
					root,
					credentials: config.credentials,
				});
	const probe = plan.kind === "custom" ? plan.kind : plan.probe;
	await pollUntilReady({
		...wait,
		probe: `${probe} probe on port ${plan.port}`,
		everyTick: false,
		check: (_container, signal) => check(plan.port, signal),
	});
}

/**
 * Built-in probes that run *inside* the container, through the runtime's CLI.
 *
 * These spawn runtime CLI processes, and they are also the probes the
 * generated compose healthcheck already runs, so a runtime reporting the
 * container healthy has just answered the same question. The host-side probes
 * (`http`, `tcp`) need no subprocess and additionally prove the port is
 * published, so they always run.
 */
const IN_CONTAINER_PROBES = ["pg_isready", "redis-cli"] as const;

/**
 * Whether the runtime has already answered this service's readiness.
 *
 * Only a positive report counts: `undefined` means the runtime runs no
 * healthcheck for it, which is not the same as unhealthy.
 */
export function runtimeAnsweredReadiness(
	config: ResolvedService,
	healthy: boolean | undefined,
): boolean {
	if (healthy !== true) return false;

	// A caller can replace Compose's probe with a different health criterion.
	const docker = config.kind === "external" ? undefined : config.docker;
	const written = docker?.kind === "preset" ? docker.override : docker?.service;
	if (written?.healthcheck !== undefined) return false;

	return isOneOf(IN_CONTAINER_PROBES, config.healthCheck);
}

/** Wait concurrently, cancelling the remaining probes if any service fails. */
export async function waitForAllServices(
	services: Record<string, ResolvedService>,
	ports: Record<string, number>,
	options: WaitForServiceOptions & {
		/** Compose service names the runtime already reports healthy. */
		healthyServices?: Set<string>;
		/** Called as soon as an individual service passes its readiness check. */
		onServiceReady?: (name: string) => void | Promise<void>;
	},
): Promise<void> {
	const {
		verbose = true,
		healthyServices,
		onServiceReady,
		runtime,
		...rest
	} = options;
	const controller = new AbortController();
	const signal = anySignal(options.signal, controller.signal);

	// Only overlap shares a listing. readServiceContainer bounds each waiter
	// independently, and only the group signal cancels the underlying request.
	let listing: ReturnType<ReadinessRuntime["containers"]> | undefined;
	const waitOptions: WaitForServiceOptions = {
		...rest,
		signal,
		verbose,
		runtime: {
			displayName: runtime.displayName,
			capabilities: runtime.capabilities,
			exec: (request) => runtime.exec(request),
			logs: (request) => runtime.logs(request),
			containers() {
				listing ??= runtime
					.containers(signal, options.projectName)
					.finally(() => {
						listing = undefined;
					});
				return listing;
			},
		},
	};

	let showedWait = false;
	const cancelWait = verbose
		? scheduleLog(SLOW_STEP_MS, () => {
				showedWait = true;
				console.log(formatWait("Waiting for services to be healthy..."));
			})
		: () => {};

	try {
		await Promise.all(
			Object.entries(services).map(async ([name, config]) => {
				await waitForService(
					name,
					config,
					ports[name],
					waitOptions,
					healthyServices?.has(config.serviceName),
				);
				await onServiceReady?.(name);
			}),
		);
	} finally {
		controller.abort();
		cancelWait();
	}

	if (showedWait) {
		console.log(formatDone("All services healthy"));
	}
}
