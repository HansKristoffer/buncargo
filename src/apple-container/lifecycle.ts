import {
	isContainerLive,
	isContainerServing,
} from "../container-runtime/container-state";
import type { RuntimeCliResult } from "../container-runtime/runtime-cli";
import type {
	ContainerDownRequest,
	ContainerUpRequest,
	RuntimeContainer,
} from "../container-runtime/types";
import { remainingTime } from "../core/deadline";
import {
	createPortOwnerSnapshotAsync,
	formatPortOwner,
	type PortOwnerSnapshot,
} from "../core/process";
import { formatDone, formatStep, formatWarn } from "../core/style";
import type { AppleContainerCli } from "./cli";
import {
	isAlreadyExistsMessage,
	isAlreadyRunningMessage,
	isMissingResourceMessage,
} from "./cli";
import { appleAvailabilityFromStatus } from "./preflight";
import {
	buildAppleRunPlan,
	type ContainerRunPlan,
	projectVolumeNames,
} from "./run-plan";
import { appleContainers, LIST_ARGS, listedContainers } from "./status";

/**
 * Run one `container` argv against the operation's shared deadline; `stream`
 * sends its output to the terminal instead of capturing it.
 */
type AppleRun = (
	args: string[],
	options?: { stream?: true },
) => Promise<RuntimeCliResult>;
/** Who holds each of these ports, read once when a start fails on one. */
type PortOwnerLookup = (ports: number[]) => Promise<PortOwnerSnapshot>;

/**
 * Starting and stopping a project's containers on Apple's runtime.
 *
 * Compose collapses this into `up`/`down`; here each step is explicit, which
 * is also why reuse is decided per container: an existing container that still
 * matches its config is started rather than recreated, so a second `dev` run
 * does not throw away a database volume's warm state.
 */

function failed(result: RuntimeCliResult, action: string): never {
	const detail = result.stderr.trim() || result.stdout.trim();
	const suffix = detail ? `: ${detail}` : "";

	throw new Error(`${action} failed (exit ${result.exitCode})${suffix}`);
}

/** {@link failed}, unless it worked or what it was to end is gone already. */
function failedUnlessGone(result: RuntimeCliResult, action: string): void {
	if (result.ok || isMissingResourceMessage(result.stderr)) return;
	failed(result, action);
}

/**
 * Turn "port in use" into a message naming whoever holds it.
 *
 * Apple's message names no port (`bind(...): Address already in use (errno:
 * 48)`), so the candidates are the ports this container publishes.
 */
async function translatePortError(
	result: RuntimeCliResult,
	action: string,
	publishedPorts: number[],
	ownersOf: PortOwnerLookup,
): Promise<never> {
	const message = `${result.stderr}\n${result.stdout}`;
	const isPortInUse =
		/address already in use|port is already allocated|already bound/i.test(
			message,
		);

	if (isPortInUse) {
		const owners = await ownersOf(publishedPorts);
		for (const port of publishedPorts) {
			const owner = owners.owner(port);
			if (owner) throw new Error(formatPortOwner(port, owner));
		}
	}

	failed(result, action);
}

/**
 * Apple sometimes reports the container it is creating as missing, seen when
 * the same name was deleted moments before. A second `run` succeeds.
 */
function isTransientRunFailure(result: RuntimeCliResult): boolean {
	return /container with id .* not found/i.test(result.stderr);
}

/**
 * The size of a new named volume. Apple formats each as a sparse ext4 image,
 * and formatting its 512G default takes about a second against ~0.4s here,
 * paid by every new checkout's database. The CLI cannot grow a volume later.
 */
const VOLUME_SIZE = "256G";

async function ensureVolume(run: AppleRun, name: string): Promise<void> {
	const result = await run(["volume", "create", "-s", VOLUME_SIZE, name]);
	if (result.ok || isAlreadyExistsMessage(result.stderr)) return;
	failed(result, `create volume ${name}`);
}

/**
 * Pull a missing image where the user can watch it. Inside `run` the pull is
 * silent, and a first pull of a database image takes minutes. The platform is
 * explicit because `image pull` otherwise fetches every platform the image has.
 */
async function pullIfMissing(
	run: AppleRun,
	plan: ContainerRunPlan,
): Promise<void> {
	const present = await run(["image", "inspect", plan.image]);
	if (present.ok) return;

	console.log(formatStep(`⬇️  Pulling ${plan.image}...`));
	const pulled = await run(
		["image", "pull", "--platform", plan.platform, plan.image],
		{ stream: true },
	);
	if (!pulled.ok) failed(pulled, `pull image ${plan.image}`);
}

async function startService(
	run: AppleRun,
	plan: ContainerRunPlan,
	existing: RuntimeContainer | undefined,
	verbose: boolean,
	ownersOf: PortOwnerLookup,
): Promise<void> {
	if (existing) {
		const { state } = existing;
		if (existing.labels.serviceHash === plan.configHash) {
			if (isContainerServing(state)) return;
			const started = await run(["start", plan.containerName]);
			if (started.ok) return;
			// A container whose state Apple did not say may be running already,
			// which `start` refuses; readiness tells whether it serves. Any other
			// refusal (a port taken, a broken image) is this start's failure.
			const runsAlready =
				state === "unknown" && isAlreadyRunningMessage(started.stderr);
			if (runsAlready) return;
			if (!isMissingResourceMessage(started.stderr)) {
				failed(started, `start container ${plan.containerName}`);
			}
		} else {
			// Announced even on a quiet reconcile pass: a container being thrown
			// away and rebuilt is the one thing here worth interrupting for.
			console.log(
				formatStep(`♻️  Recreating ${plan.serviceName} (config changed)`),
			);
			// Stopped first: `delete --force` kills, and the container being
			// replaced is usually a database with a volume to keep consistent.
			// Only a container known to be stopped skips it. One in a state
			// Apple did not say may refuse the stop for being stopped already,
			// which is no reason to fail.
			if (isContainerLive(state)) {
				const stopped = await run(["stop", plan.containerName]);
				if (isContainerServing(state)) {
					failedUnlessGone(stopped, `stop container ${plan.containerName}`);
				}
			}
			failedUnlessGone(
				await run(["delete", "--force", plan.containerName]),
				`delete container ${plan.containerName}`,
			);
		}
	}

	if (verbose) await pullIfMissing(run, plan);

	// The plan already carries interpolated values, so nothing depends on the
	// child's own environment.
	let result = await run(plan.runArgs);
	if (!result.ok && isTransientRunFailure(result)) {
		result = await run(plan.runArgs);
	}

	if (!result.ok) {
		await translatePortError(
			result,
			`start container ${plan.containerName}`,
			plan.publishedPorts,
			ownersOf,
		);
	}
}

export async function appleUp(
	cli: AppleContainerCli,
	request: ContainerUpRequest,
): Promise<void> {
	const { verbose = true, signal } = request;
	const run = appleRunner(cli, {
		signal,
		timeoutMs: request.timeoutMs ?? 600_000,
	});
	// Asked of Apple itself: its port forwarder holds the socket, so the host
	// lookup alone names the forwarder rather than the container behind it.
	const runtime = {
		name: "apple" as const,
		containers: (listing?: AbortSignal) => appleContainers(cli, listing),
	};
	const ownersOf = (ports: number[]) =>
		createPortOwnerSnapshotAsync({
			runtime,
			ports,
			alwaysReadContainers: true,
			signal,
		});

	const plan = buildAppleRunPlan({
		projectName: request.projectName,
		model: request.model,
		root: request.root,
		env: request.envVars,
		serviceNames: request.serviceNames,
	});

	if (verbose) console.log(formatStep("📦 Starting Apple containers..."));

	// Gated on verbose so the reconcile pass over already-running services does
	// not repeat it on every command that touches the environment.
	if (verbose && plan.unsupportedKeys.length > 0) {
		console.warn(
			formatWarn(
				`Apple container ignores these compose keys: ${plan.unsupportedKeys.join(", ")}. Use docker.runtime: "docker" if you need them.`,
			),
		);
	}

	// Create volumes and read the container inventory together so neither waits
	// on the other; every service still decides reuse against one snapshot.
	// Output that is not JSON is no inventory: read as empty, every `run`
	// below would collide with a container that is there.
	const [inventory] = await Promise.all([
		run(LIST_ARGS),
		...plan.volumes.map((volume) => ensureVolume(run, volume)),
	]);
	const containers = listedContainers(inventory);
	if (!containers) failed(inventory, "read container inventory");
	const existing = new Map(
		containers.map((container) => [container.id, container]),
	);

	for (const service of plan.services) {
		await startService(
			run,
			service,
			existing.get(service.containerName),
			verbose,
			ownersOf,
		);
	}

	if (verbose) console.log(formatDone("Containers started"));
}

export async function appleDown(
	cli: AppleContainerCli,
	request: ContainerDownRequest,
): Promise<void> {
	const { verbose = true, removeVolumes = false } = request;
	const run = appleRunner(cli, {
		signal: request.signal,
		timeoutMs: request.timeoutMs ?? 120_000,
	});

	const inventory = await run(LIST_ARGS);
	if (!inventory.ok) {
		// A stopped system service runs no containers, so there is nothing to
		// stop, as with Docker's daemon. Asked only after the listing failed,
		// to keep every other teardown at one process. A status that did not
		// answer may be a service holding every container and port here.
		// Volumes cannot be removed without it, and a reset that silently kept
		// them would not be.
		const status = await run(["system", "status"]);
		if (appleAvailabilityFromStatus(status).state !== "down") {
			failed(inventory, "read container inventory");
		}

		if (removeVolumes) {
			throw new Error(
				`Apple container is not running, so the volumes of ${request.projectName} were not removed. Start it with \`container system start\`, then run again.`,
			);
		}

		if (verbose) {
			console.log(
				formatStep("ℹ Apple container is not running. Nothing to stop."),
			);
		}

		return;
	}

	// Answered, but not with JSON: nothing here says the project is empty.
	const containers = listedContainers(inventory);
	if (!containers) failed(inventory, "read container inventory");

	const records = containers.filter(
		(container) => container.labels.project === request.projectName,
	);

	if (records.length === 0 && !removeVolumes) {
		if (verbose) console.log(formatStep("ℹ No Apple containers to stop."));
		return;
	}

	if (verbose) {
		console.log(
			formatStep(
				removeVolumes
					? "🗑️  Stopping containers and removing volumes..."
					: "🛑 Stopping containers...",
			),
		);
	}

	const ids = records.map((record) => record.id);

	if (ids.length > 0) {
		// `delete --force` kills, so everything not known to be stopped gets a
		// graceful stop first: a container whose state Apple did not say may
		// be a database that is running.
		const running = records
			.filter((record) => isContainerServing(record.state))
			.map((record) => record.id);
		const unsure = records
			.filter(
				({ state }) => isContainerLive(state) && !isContainerServing(state),
			)
			.map((record) => record.id);

		// Reporting "Containers stopped" over a failed stop would send the caller
		// away believing the ports are free.
		if (running.length > 0) {
			failedUnlessGone(
				await run(["stop", ...running]),
				`stop containers ${running.join(", ")}`,
			);
		}

		// Asked apart: one that was stopped already may fail the stop, and the
		// delete below still removes it.
		if (unsure.length > 0) await run(["stop", ...unsure]);

		failedUnlessGone(
			await run(["delete", "--force", ...ids]),
			`delete containers ${ids.join(", ")}`,
		);
	}

	if (removeVolumes) {
		if (!request.model) {
			throw new Error(
				"Cannot remove volumes without the compose model: their names are derived from it.",
			);
		}

		// Every volume is tried, then the run fails: a reset that reported
		// success over a kept volume hands the next run the old database.
		const kept: string[] = [];
		for (const volume of projectVolumeNames(
			request.projectName,
			request.model,
		)) {
			const result = await run(["volume", "delete", volume]);
			if (!result.ok && !isMissingResourceMessage(result.stderr)) {
				kept.push(`${volume}: ${result.stderr.trim()}`);
			}
		}

		if (kept.length > 0) {
			const message = `Could not remove the volumes of ${request.projectName}:\n  ${kept.join("\n  ")}\nRemove them with \`container volume delete <name>\`, or run the reset again.`;
			throw new Error(message);
		}
	}

	if (verbose) console.log(formatDone("Containers stopped"));
}

export async function appleStopByIds(
	cli: AppleContainerCli,
	ids: string[],
): Promise<void> {
	if (ids.length === 0) return;
	const result = await cli.runAsync(["stop", ...ids], {
		inherit: true,
		timeoutMs: 60_000,
	});

	// As in `appleDown`: a failed stop must not read as freed ports.
	failedUnlessGone(result, `stop containers ${ids.join(", ")}`);
}

/** One runner per operation, so every step it takes shares one deadline. */
function appleRunner(
	cli: AppleContainerCli,
	options: { signal?: AbortSignal; timeoutMs: number },
): AppleRun {
	const deadline = performance.now() + options.timeoutMs;
	return (args, { stream } = {}) => {
		options.signal?.throwIfAborted();
		if (remainingTime(deadline) === 0) {
			throw new Error("Apple container operation timed out");
		}

		return cli.runAsync(args, {
			signal: options.signal,
			inherit: stream === true,
			timeoutMs: remainingTime(deadline),
		});
	};
}
