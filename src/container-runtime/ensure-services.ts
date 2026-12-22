import { recordFromKeys } from "hanzio";
import { recordStartupMetric } from "../core/startup-metrics";
import type { AssignedPortTarget, ComposeDocument } from "../docker-compose";
import {
	canProveServiceInputs,
	interpolationEnv,
	serviceFingerprint,
	serviceHashEnv,
} from "../docker-compose/interpolate";
import type { ResolvedService } from "../types";
import { assertServiceCapabilities } from "./capabilities";
import {
	portOwnersOf,
	serviceContainerOf,
	serviceStatesOf,
} from "./containers";
import { initializeReadyService } from "./minio-buckets";
import { waitForAllServices } from "./readiness";
import { assertServicePortsClaimable } from "./service-ports";
import type { ContainerRuntimeAdapter, RuntimeContainer } from "./types";

/** The project's containers, or undefined when the runtime could not list them. */
async function listContainers({
	runtime,
	projectName,
	signal,
}: EnsureServicesRunningRequest): Promise<RuntimeContainer[] | undefined> {
	try {
		return await runtime.containers(signal, projectName);
	} catch {
		signal?.throwIfAborted();
		return undefined;
	}
}

/**
 * The host port the runtime picked for each assigned port key, read off its
 * listing. A key whose container publishes nothing (it already exited) is
 * left out, and readiness reports that container.
 */
function assignedHostPortsOf(
	containers: readonly RuntimeContainer[],
	projectName: string,
	targets: Readonly<Record<string, AssignedPortTarget>>,
): Record<string, number> {
	const hostPorts: Record<string, number> = {};

	for (const [portKey, target] of Object.entries(targets)) {
		const container = serviceContainerOf(
			containers,
			projectName,
			target.service,
		);
		const hostPort = container?.ports.find(
			(port) =>
				(container.targetPorts?.[port] ?? port) === target.containerPort,
		);

		if (hostPort !== undefined) hostPorts[portKey] = hostPort;
	}

	return hostPorts;
}

export interface EnsureServicesRunningRequest {
	noDeps?: boolean;
	signal?: AbortSignal;
	runtime: ContainerRuntimeAdapter;
	root: string;
	projectName: string;
	/**
	 * The configured `projectPrefix`, so a port conflict with a stack this
	 * checkout left under an old name says so. Without it the conflict names
	 * the holder only.
	 */
	projectPrefix?: string;
	envVars: Record<string, string>;
	services: Record<string, ResolvedService>;
	ports: Record<string, number>;
	model: ComposeDocument;
	composeFile?: string;
	verbose?: boolean;
	wait?: boolean;
	/** Override the runtime's auto-start. Default: the runtime's own policy. */
	autoStartRuntime?: boolean;
	/** `docker.startCommand`; see {@link EnsureRuntimeOptions.startCommand}. */
	runtimeStartCommand?: string;
	/**
	 * Port keys the model publishes on runtime-assigned host ports: their
	 * `ports` entries are ignored, and readiness probes the host ports read
	 * back after `up`.
	 */
	assignedPorts?: Readonly<Record<string, AssignedPortTarget>>;
	/**
	 * Called as soon as an individual service passes readiness and post-ready
	 * initialization (e.g. bucket creation), allowing dependent preparation
	 * steps to overlap slower sibling containers.
	 */
	onServiceReady?: (name: string) => void;
}

/**
 * Ensure the requested service subset is running and healthy.
 *
 * `started` is whether this call brought containers up, created, started or
 * recreated them, rather than finding every one running from this config.
 */
export async function ensureServicesRunning(
	request: EnsureServicesRunningRequest,
): Promise<{
	started: boolean;
	composeServiceNames: string[];
	/** The host port read back for each of `assignedPorts` that publishes one. */
	assignedHostPorts: Record<string, number>;
}> {
	const {
		runtime,
		root,
		projectName,
		services,
		ports,
		model,
		verbose = true,
		wait = true,
		signal,
		assignedPorts = {},
	} = request;

	signal?.throwIfAborted();
	if (Object.keys(services).length === 0) {
		return { started: false, composeServiceNames: [], assignedHostPorts: {} };
	}

	assertServiceCapabilities(runtime, services);

	// A listing that answers proves the runtime is up, so only one that fails
	// asks the runtime to start, or to throw why it cannot. That keeps a warm
	// start at one runtime call inside the project lock.
	let before = await listContainers(request);
	if (!before) {
		await runtime.ensureRunning({
			autoStart: request.autoStartRuntime,
			startCommand: request.runtimeStartCommand,
			verbose,
			signal,
		});
		before = await listContainers(request);
	}

	// An assigned port is free by construction: the runtime picks it at `up`.
	const claimedPorts = Object.fromEntries(
		Object.entries(ports).filter(([key]) => !(key in assignedPorts)),
	);
	await assertServicePortsClaimable(
		runtime,
		services,
		claimedPorts,
		{
			root,
			projectName,
			projectPrefix: request.projectPrefix,
			// Unlisted, the port check asks the runtime again.
			containerOwners: before && portOwnersOf(before, runtime.name),
		},
		signal,
	);

	const composeServiceNames = Object.values(services).map(
		(service) => service.serviceName,
	);

	// Per-service fingerprints use the same effective environment passed to
	// the backend, and remain stable when a later run selects another subset.
	const effectiveEnv = interpolationEnv(projectName, request.envVars);
	const hashes = recordFromKeys(Object.keys(model.services), (name) =>
		serviceFingerprint(model, name, effectiveEnv),
	);

	const runtimeEnv = {
		...effectiveEnv,
		...Object.fromEntries(
			Object.entries(hashes).map(([name, hash]) => [
				serviceHashEnv(name),
				hash,
			]),
		),
	};

	const states = serviceStatesOf(before ?? [], projectName);
	const alreadyRunning = composeServiceNames.every((name) =>
		states.some((state) => state.service === name && state.serving),
	);

	// A container with no hash is not a match: "cannot compare" has to mean
	// reconcile, or an upgrade would leave a project running yesterday's
	// config forever.
	const stateOf = new Map(states.map((state) => [state.service, state]));
	const upToDate = composeServiceNames.every((name) => {
		const state = stateOf.get(name);
		return (
			state?.serving === true &&
			state.serviceHash === hashes[name] &&
			canProveServiceInputs(model, name, effectiveEnv)
		);
	});

	// `up` is the only place either backend compares a running container
	// against its config, so it cannot be skipped unconditionally: an edited
	// image, port or env var would take effect only after a manual `--down`.
	// The hashes cover the interpolated definition of every selected service,
	// so only an exact match skips `up`, which on an unchanged stack still
	// costs most of a second.
	recordStartupMetric(upToDate ? "container reuse" : "container reconcile");
	if (!upToDate) {
		await runtime.up({
			noDeps: request.noDeps,
			signal,
			root,
			projectName,
			envVars: runtimeEnv,
			model,
			serviceNames: composeServiceNames,
			composeFile: request.composeFile,
			verbose: verbose && !alreadyRunning,
		});
	}

	const jobsOnly = Object.fromEntries(
		Object.entries(services).filter(([, service]) => service.kind === "job"),
	);
	const waitFor = wait ? services : jobsOnly;
	const assigning = Object.keys(assignedPorts).length > 0;
	const waiting = Object.keys(waitFor).length > 0;

	// The listing from before an `up` describes the previous containers. A new
	// one is only for the ports the runtime picked: a container that just
	// started reports no health yet, so each service is probed either way.
	let listing = upToDate ? before : undefined;
	if (!upToDate && assigning) listing = await listContainers(request);
	const assignedHostPorts = assignedHostPortsOf(
		listing ?? [],
		projectName,
		assignedPorts,
	);

	if (waiting) {
		const effectivePorts = { ...ports, ...assignedHostPorts };
		await waitForAllServices(waitFor, effectivePorts, {
			signal,
			runtime,
			projectName,
			verbose,
			root,
			healthyServices: new Set(
				serviceStatesOf(listing ?? [], projectName)
					.filter((state) => state.serving && state.healthy)
					.map((state) => state.service),
			),
			onServiceReady: async (name) => {
				await initializeReadyService(
					waitFor[name],
					effectivePorts[name],
					signal,
				);
				request.onServiceReady?.(name);
			},
		});
	}

	// Not `!alreadyRunning`: a config change recreates containers that were
	// all running, and that start is still one.
	return { started: !upToDate, composeServiceNames, assignedHostPorts };
}
