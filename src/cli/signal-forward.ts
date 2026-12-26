import { CommandSignalError, shellExitCode } from "../core/process/exec";

const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Run a foreground command, forwarding SIGINT/SIGTERM/SIGHUP to it.
 *
 * Forwards the actual signal, but keeps shell exit semantics (130/143/129)
 * even if the child's signal handler exits successfully after its own cleanup.
 */
export async function runForwardingSignals(
	run: (signal: AbortSignal) => Promise<{ exitCode: number }>,
): Promise<number> {
	const controller = new AbortController();
	let interrupted: number | undefined;

	const interrupt = (signal: NodeJS.Signals) => {
		interrupted = shellExitCode(null, signal);
		controller.abort(new CommandSignalError(signal));
	};
	for (const signal of FORWARDED_SIGNALS) process.on(signal, interrupt);

	try {
		const result = await run(controller.signal);
		return interrupted ?? result.exitCode;
	} finally {
		for (const signal of FORWARDED_SIGNALS) process.off(signal, interrupt);
	}
}

/**
 * A shell command with extra arguments appended, as argv.
 *
 * Handing the arguments to `sh` as positional parameters means none of them is
 * ever re-parsed by the shell, so nothing has to be quoted.
 */
export function withAppendedArgs(
	command: string,
	args: readonly string[],
): string | string[] {
	return args.length === 0
		? command
		: ["sh", "-c", `${command} "$@"`, "sh", ...args];
}
