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

export interface AppleContainerCli {
	/** Whether the binary could be found at all. */
	readonly found: boolean;
	run(
		args: string[],
		options?: Pick<RuntimeCliOptions, "timeoutMs">,
	): RuntimeCliResult;
	runAsync(
		args: string[],
		options?: RuntimeCliOptions,
	): Promise<RuntimeCliResult>;
}

export const APPLE_CONTAINER_COMMAND = "container";

/** @param binary Path to the `container` binary; falls back to a PATH lookup. */
export function createAppleContainerCli(binary?: string): AppleContainerCli {
	const path = binary ?? lookupOnPath(APPLE_CONTAINER_COMMAND);
	const command = path ?? APPLE_CONTAINER_COMMAND;

	return {
		found: path !== undefined && existsSync(path),
		run: (args, options) => runRuntimeCli(command, args, options),
		runAsync: (args, options) => runRuntimeCliAsync(command, args, options),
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
