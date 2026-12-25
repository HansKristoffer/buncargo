import { arch, platform } from "node:os";
import { containerRuntimeDisplayName } from "../container-runtime/names";
import type { RuntimeCliResult } from "../container-runtime/runtime-cli";
import {
	ContainerRuntimeUnavailableError,
	type EnsureRuntimeOptions,
	type RuntimeAvailability,
} from "../container-runtime/types";
import { pollUntil, remainingTime } from "../core/deadline";
import { isCI } from "../core/runtime-flags";
import { formatDone, formatStep, formatWait } from "../core/style";
import type { AppleContainerCli } from "./cli";
import { APPLE_CONTAINER_COMMAND, createAppleContainerCli } from "./cli";

function unavailable(remediation: string): ContainerRuntimeUnavailableError {
	const displayName = containerRuntimeDisplayName("apple");
	return new ContainerRuntimeUnavailableError(
		"apple",
		displayName,
		remediation,
	);
}

/** Apple's runtime is Apple silicon macOS only; nothing else can run it. */
export function isAppleContainerSupported(): boolean {
	return platform() === "darwin" && arch() === "arm64";
}

/** Whether this machine can run Apple's runtime and has it installed. */
export function isAppleContainerInstalled(): boolean {
	return isAppleContainerSupported() && createAppleContainerCli().found;
}

/** An unsupported machine or a missing binary runs nothing. */
export function appleContainerAvailability(
	cli: AppleContainerCli,
): RuntimeAvailability {
	if (!isAppleContainerSupported() || !cli.found) return { state: "down" };

	return appleAvailabilityFromStatus(cli.run(["system", "status"]));
}

/**
 * Only a status that answered reads as down: one cut off may be a service
 * running every container.
 */
export function appleAvailabilityFromStatus(
	status: RuntimeCliResult,
): RuntimeAvailability {
	if (status.ok) return { state: "up" };

	if (status.status === "timedOut") {
		return {
			state: "unreachable",
			detail: "Apple container did not answer in time",
		};
	}

	return { state: "down" };
}

/**
 * What a run does about a system service that is down. Without `autoStart`,
 * which defaults to off in CI, CI waits for the one its runner is bringing up.
 */
export function appleStartAction(
	autoStart: boolean,
	ci: boolean,
): "start" | "wait" | "refuse" {
	if (autoStart) return "start";
	return ci ? "wait" : "refuse";
}

const START_REMEDIATION = `Run \`${APPLE_CONTAINER_COMMAND} system start\` and try again, or set docker.runtime: "docker".`;

/**
 * What fixes a `container system start` that failed. Without a kernel it stops
 * at the prompt that offers one, which only a run in a terminal can answer.
 */
export function appleStartFailureRemediation(
	started: RuntimeCliResult,
): string {
	const detail = started.stderr.trim();
	const lastError = detail ? ` Last error: ${detail}` : "";
	const noKernel = /kernel/i.test(`${started.stderr}\n${started.stdout}`);

	if (noKernel) {
		return `Apple container has no kernel installed yet. Run \`${APPLE_CONTAINER_COMMAND} system start\` once in a terminal, which asks before installing one, then try again; or set docker.runtime: "docker".${lastError}`;
	}

	return `${START_REMEDIATION}${lastError}`;
}

/**
 * Bring the Apple container services up, or explain how to. Never passes
 * `--enable-kernel-install`, which installs a kernel without asking.
 */
export async function ensureAppleContainerRunning(
	cli: AppleContainerCli,
	options: EnsureRuntimeOptions = {},
): Promise<void> {
	const ci = isCI();
	const {
		autoStart = !ci,
		timeoutMs = 60_000,
		verbose = true,
		signal,
	} = options;

	if (!isAppleContainerSupported()) {
		throw unavailable(
			`Apple container requires macOS on Apple silicon (this host is ${platform()}/${arch()}). Use docker.runtime: "docker".`,
		);
	}

	const deadline = performance.now() + timeoutMs;
	const running = async () => {
		const status = await cli.runAsync(["system", "status"], {
			signal,
			timeoutMs: Math.min(5000, remainingTime(deadline)),
		});

		return status.ok;
	};
	if (await running()) return;

	if (!cli.found) {
		throw unavailable(
			`Install it from https://github.com/apple/container, or point docker.binary / BUNCARGO_CONTAINER_BINARY at the "${APPLE_CONTAINER_COMMAND}" binary.`,
		);
	}

	const action = appleStartAction(autoStart, ci);
	if (action === "refuse") throw unavailable(START_REMEDIATION);

	let started: RuntimeCliResult | undefined;
	if (action === "start") {
		if (verbose) {
			console.log(
				formatStep("📦 Apple container is not running. Starting services..."),
			);
		}

		started = await cli.runAsync(["system", "start", "--timeout", "30"], {
			signal,
			timeoutMs: Math.min(30000, remainingTime(deadline)),
		});

		// A start that failed (on a machine never set up, it stops at the
		// kernel prompt) will not come up by waiting: say so now, not after
		// the timeout.
		if (!started.ok && !(await running())) {
			throw unavailable(appleStartFailureRemediation(started));
		}
	} else if (verbose) {
		console.log(formatWait("Waiting for Apple container..."));
	}

	const ready = await pollUntil(running, {
		timeoutMs: remainingTime(deadline),
		intervalMs: 1000,
		signal,
	});
	if (ready) {
		if (verbose) console.log(formatDone("Apple container is ready"));
		return;
	}

	throw unavailable(
		started ? appleStartFailureRemediation(started) : START_REMEDIATION,
	);
}
