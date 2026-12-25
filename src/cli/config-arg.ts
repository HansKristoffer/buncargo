import { CliError } from "./errors";

/**
 * Built-in commands whose arguments include free-form tokens or child-command
 * flags where a trailing `--config` belongs to the forwarded payload.
 */
const FORWARD_CONFIG_COMMANDS = new Set(["prisma", "send", "exec", "run"]);

/**
 * Take `--config <path>` / `--config=<path>` out of the CLI's argv, up to `--`.
 * Every command takes it before its name. After it, only a built-in one that
 * forwards nothing: an integration's own `--config` is never stolen.
 */
export function extractConfigFlag(
	args: readonly string[],
	isBuiltInCommand: (name: string) => boolean,
): { configPath?: string; args: string[] } {
	const separator = args.indexOf("--");
	const end = separator === -1 ? args.length : separator;
	const asksForHelp = args
		.slice(0, end)
		.some((arg) => arg === "--help" || arg === "-h");

	const kept: string[] = [];
	let configPath: string | undefined;
	let index = 0;
	while (index < end) {
		const arg = args[index];
		const isConfig = arg === "--config" || arg.startsWith("--config=");
		if (!isConfig) {
			kept.push(arg);
			index += 1;
			// The first is the command: what follows one of these is its own.
			const isCommand = kept.length === 1;
			const ownsRest =
				FORWARD_CONFIG_COMMANDS.has(arg) || !isBuiltInCommand(arg);
			if (isCommand && ownsRest) break;
			continue;
		}

		const inline = arg.startsWith("--config=");
		const value = inline ? arg.slice("--config=".length) : args[index + 1];
		const isMissing = !value || (!inline && value.startsWith("-"));
		index += inline || isMissing ? 1 : 2;
		// `--help` still prints with a `--config` that would be refused.
		if (asksForHelp) continue;

		if (isMissing) {
			throw new CliError("--config requires a value: --config=<path>.");
		}
		if (configPath !== undefined) {
			throw new CliError("--config is given twice.");
		}
		configPath = value;
	}

	return { configPath, args: [...kept, ...args.slice(index)] };
}
