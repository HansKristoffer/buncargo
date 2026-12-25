/** How both backends execute their runtime's binary: as argv, without a shell. */

import { type CommandResult, execAsync, runSync } from "../core/process/exec";
import { lookupOnPath } from "../core/tool-binary";

/**
 * How one invocation ended: it exited 0, exited with another code, could not
 * start because there is no such binary, or was killed at its timeout. A
 * missing binary is not a daemon that refused.
 */
type RuntimeCliStatus = "ok" | "exit" | "notFound" | "timedOut";

export interface RuntimeCliResult {
	status: RuntimeCliStatus;
	/** `status === "ok"`. */
	ok: boolean;
	exitCode: number;
	stdout: string;
	stderr: string;
}

export interface RuntimeCliOptions {
	signal?: AbortSignal;
	/** Default: 10 seconds. */
	timeoutMs?: number;
	cwd?: string;
	env?: Record<string, string>;
	/** Stream to the terminal instead of capturing. */
	inherit?: boolean;
}

const DEFAULT_TIMEOUT_MS = 10_000;

function cliResult(
	binary: string,
	{ timedOut, exitCode, stdout, stderr }: CommandResult,
	env: NodeJS.ProcessEnv = process.env,
): RuntimeCliResult {
	let status: RuntimeCliStatus = "exit";
	if (timedOut) status = "timedOut";
	else if (exitCode === 0) status = "ok";
	// The runners report a missing binary as a failed exit, so only the failure
	// path asks the PATH: a scan, no fork.
	else if (lookupOnPath(binary, env) === undefined) status = "notFound";

	return { status, ok: status === "ok", exitCode, stdout, stderr };
}

/** What a failed command said, or that it exited saying nothing. */
export function cliFailure(result: RuntimeCliResult, command: string): string {
	return result.stderr.trim() || `${command} exited ${result.exitCode}`;
}

/** Run the binary and block until it ends, for the synchronous probes. */
export function runRuntimeCli(
	binary: string,
	args: string[],
	options: Pick<RuntimeCliOptions, "timeoutMs"> = {},
): RuntimeCliResult {
	const result = runSync([binary, ...args], {
		timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
	});

	// A probe any signal cut off gave no answer.
	const timedOut = result.timedOut || result.signal !== null;
	return cliResult(binary, { ...result, timedOut });
}

/** Run the binary without blocking, so a pull or probe stays cancellable. */
export async function runRuntimeCliAsync(
	binary: string,
	args: string[],
	options: RuntimeCliOptions = {},
): Promise<RuntimeCliResult> {
	const result = await execAsync(
		[binary, ...args],
		options.cwd ?? process.cwd(),
		options.env ?? {},
		{
			verbose: options.inherit,
			throwOnError: false,
			signal: options.signal,
			timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			killGraceMs: 0,
		},
	);
	options.signal?.throwIfAborted();

	return cliResult(binary, result, { ...process.env, ...options.env });
}
