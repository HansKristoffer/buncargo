import { join } from "node:path";
import { type CommandResult, runSync } from "../core/process/exec";
import { type EnvOverrides, envWith } from "../core/test-env.testing";

/**
 * The CLI from source, as `bunx buncargo` runs it. A child inherits the
 * preload's temporary `HOME`, stubbed runtimes and dead `DOCKER_HOST`; a test
 * moves what it needs through `env`, never a fresh environment of its own.
 */
export const CLI = [process.execPath, join(import.meta.dir, "bin.ts")];

export interface CliOptions {
	/** Over `process.env`; `undefined` unsets a variable (see `NOT_CI`). */
	env?: EnvOverrides;
	/** Written to stdin; without it stdin is closed. */
	input?: string;
	timeoutMs?: number;
}

/** `buncargo <args>` in `cwd`, to completion. Blocks the test's event loop. */
export function runCli(
	cwd: string,
	args: readonly string[],
	options: CliOptions = {},
): CommandResult {
	return runSync([...CLI, ...args], {
		cwd,
		env: envWith(options.env),
		input: options.input,
		timeoutMs: options.timeoutMs,
	});
}

/**
 * `buncargo <args>` in `cwd`, without blocking: for a test whose own process
 * serves the child (a fake Infisical, a stand-in run) while it runs.
 */
export async function spawnCli(
	cwd: string,
	args: readonly string[],
	options: CliOptions = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const child = Bun.spawn([...CLI, ...args], {
		cwd,
		env: envWith(options.env),
		stdin: options.input === undefined ? "ignore" : new Blob([options.input]),
		stdout: "pipe",
		stderr: "pipe",
		timeout: options.timeoutMs,
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { exitCode, stdout, stderr };
}
