/**
 * How both backends execute their runtime's binary (`docker`, Apple's
 * `container`): as argv, without a shell, so nothing has to quote a project
 * name, a compose path or a binary path that contains a space, and so the two
 * backends report a missing binary and a timeout the same way.
 */

import { spawnSync } from "node:child_process";
import { execAsync } from "../core/process/exec";
import { recordStartupMetric } from "../core/startup-metrics";
import { lookupOnPath } from "../core/tool-binary";

/**
 * How one invocation ended: it exited 0, exited with another code, could not
 * start because there is no such binary, or was killed at its timeout. A
 * missing binary is not a daemon that refused.
 */
type RuntimeCliStatus = "ok" | "exit" | "notFound" | "timedOut";

export interface RuntimeCliResult {
	status: RuntimeCliStatus;
	/** `status === "ok"`, kept for the many callers that only ask that. */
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
	status: RuntimeCliStatus,
	exitCode: number,
	stdout: string,
	stderr: string,
): RuntimeCliResult {
	return { status, ok: status === "ok", exitCode, stdout, stderr };
}

/** Run the binary and block until it ends, for the synchronous probes. */
export function runRuntimeCli(
	binary: string,
	args: string[],
	options: RuntimeCliOptions = {},
): RuntimeCliResult {
	recordStartupMetric("subprocesses");
	const result = spawnSync(binary, args, {
		cwd: options.cwd,
		timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
		killSignal: "SIGKILL",
		encoding: "utf-8",
		env: options.env ? { ...process.env, ...options.env } : process.env,
		stdio: options.inherit
			? ["pipe", "inherit", "inherit"]
			: ["pipe", "pipe", "pipe"],
	});

	// Bun reports a kill at the timeout as `ETIMEDOUT` with the kill signal; a
	// signal or a missing exit code alone is read the same way, so a probe
	// that was cut off never reads as an answer.
	const killed = result.signal !== null;
	if (result.error) {
		const { error } = result;
		const code = "code" in error ? error.code : undefined;

		let status: RuntimeCliStatus = "exit";
		if (killed || code === "ETIMEDOUT") status = "timedOut";
		else if (code === "ENOENT") status = "notFound";

		return cliResult(status, 1, "", error.message);
	}

	const stdout = result.stdout ?? "";
	const stderr = result.stderr ?? "";
	if (killed || result.status === null) {
		return cliResult("timedOut", 1, stdout, stderr);
	}
	return cliResult(
		result.status === 0 ? "ok" : "exit",
		result.status,
		stdout,
		stderr,
	);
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

	const { exitCode, stdout, stderr } = result;
	if (result.timedOut) return cliResult("timedOut", exitCode, stdout, stderr);
	if (exitCode === 0) return cliResult("ok", exitCode, stdout, stderr);
	// The async spawn reports a missing binary as a failed exit with Node's
	// code dropped, so the failure path asks the PATH itself: a scan, no fork.
	const env = { ...process.env, ...options.env };
	const missing = lookupOnPath(binary, env) === undefined;
	return cliResult(missing ? "notFound" : "exit", exitCode, stdout, stderr);
}
