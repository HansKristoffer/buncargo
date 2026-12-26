import { existsSync } from "node:fs";
import {
	type RuntimeCliOptions,
	type RuntimeCliResult,
	runRuntimeCli,
	runRuntimeCliAsync,
} from "../container-runtime/runtime-cli";
import { lookupOnPath } from "../core/tool-binary";

/** The one place Apple's `container` binary is executed. */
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
 * The container or volume is gone. Not a missing image or mount folder: a
 * `start` that failed for one would fall through to a `run` that collides
 * with the container still there.
 */
export function isMissingResourceMessage(message: string): boolean {
	const aboutImage = /\bimage\b[^\n]*not ?found/i.test(message);
	return /not ?found/i.test(message) && !aboutImage;
}

/**
 * The resource being created is there already. Apple prefixes the error
 * with its code (`Error: exists: "volume … already exists"`); a bare
 * "exists" elsewhere in a failure is no such answer.
 */
export function isAlreadyExistsMessage(message: string): boolean {
	return /already exists|already in use|\bexists:/i.test(message);
}
