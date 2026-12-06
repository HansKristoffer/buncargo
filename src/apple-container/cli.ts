import { existsSync } from "node:fs";
import {
	type RuntimeCliOptions,
	type RuntimeCliResult,
	runRuntimeCli,
	runRuntimeCliAsync,
} from "../container-runtime/runtime-cli";
import { lookupOnPath } from "../core/tool-binary";

/**
 * The one place Apple's `container` binary is executed.
 *
 * Injectable so the lifecycle and status layers can be tested without the
 * runtime installed. Spawned as argv without a shell, so nothing here has to
 * quote a volume path or an image argument, matching the Docker backend.
 */

export interface AppleCliResult {
	ok: boolean;
	exitCode: number;
	stdout: string;
	stderr: string;
	/** Killed at its timeout rather than answering. */
	timedOut?: boolean;
}

export interface AppleContainerCli {
	/** Absolute path or bare command name being executed. */
	readonly binary: string;
	/** Whether the binary could be found at all. */
	readonly found: boolean;
	run(args: string[], options?: RuntimeCliOptions): AppleCliResult;
	runAsync(
		args: string[],
		options?: RuntimeCliOptions,
	): Promise<AppleCliResult>;
}

export const APPLE_CONTAINER_COMMAND = "container";

function appleResult({
	status,
	ok,
	exitCode,
	stdout,
	stderr,
}: RuntimeCliResult): AppleCliResult {
	const timedOut = status === "timedOut";
	return { ok, exitCode, stdout, stderr, ...(timedOut ? { timedOut } : {}) };
}

export function createAppleContainerCli(
	options: { binary?: string } = {},
): AppleContainerCli {
	const override = options.binary;
	const resolved =
		override ??
		lookupOnPath(APPLE_CONTAINER_COMMAND) ??
		APPLE_CONTAINER_COMMAND;
	const found = override
		? existsSync(override)
		: resolved !== APPLE_CONTAINER_COMMAND;

	return {
		binary: resolved,
		found,
		async runAsync(args, runOptions) {
			return appleResult(await runRuntimeCliAsync(resolved, args, runOptions));
		},
		run(args, runOptions) {
			return appleResult(runRuntimeCli(resolved, args, runOptions));
		},
	};
}

/**
 * Apple phrases "no such container" (or volume) several ways depending on
 * the subcommand. A missing image is not one: read as a missing container, a
 * `start` that failed for its image would fall through to a `run` that
 * collides with the container still there.
 */
export function isMissingResourceMessage(message: string): boolean {
	const missing =
		/not ?found|no such|does not exist|unknown container|not exist/i.test(
			message,
		);
	const aboutImage =
		/\bimage\b[^\n]*not ?found|no such image|manifest unknown/i.test(message);
	return missing && !aboutImage;
}

/** `start` refused because the container runs already. */
export function isAlreadyRunningMessage(message: string): boolean {
	return /already (running|started)/i.test(message);
}

/**
 * The resource being created is there already. Apple prefixes the error
 * with its code (`Error: exists: "volume … already exists"`); a bare
 * "exists" elsewhere in a failure is no such answer.
 */
export function isAlreadyExistsMessage(message: string): boolean {
	return /already exists|already in use|\bexists:/i.test(message);
}
