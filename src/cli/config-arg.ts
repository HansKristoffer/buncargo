/**
 * Extract `--config <path>` / `--config=<path>` from CLI argv before command
 * dispatch, so every command accepts it before the command name, and built-in
 * non-forwarding commands also accept it after the command name without
 * leaking past `--` or colliding with forwarded/integration flags.
 */

interface ExtractedConfigFlag {
	readonly configPath?: string;
	readonly args: string[];
	readonly asksForHelp: boolean;
	readonly error?: string;
}

interface ExtractConfigOptions {
	/**
	 * Whether a command name is a built-in CLI command. Unknown / integration
	 * commands only accept leading `--config` before the command name so their
	 * own `--config` flag is never stolen.
	 */
	readonly isBuiltInCommand: (name: string) => boolean;
}

/**
 * Built-in commands whose arguments include free-form tokens or child-command
 * flags where a trailing `--config` belongs to the forwarded payload.
 */
const FORWARD_CONFIG_COMMANDS = new Set(["prisma", "send", "exec", "run"]);

export function extractConfigFlag(
	args: readonly string[],
	options: ExtractConfigOptions,
): ExtractedConfigFlag {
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
				FORWARD_CONFIG_COMMANDS.has(arg) || !options.isBuiltInCommand(arg);
			if (isCommand && ownsRest) break;
			continue;
		}

		const inline = arg.startsWith("--config=");
		const value = inline ? arg.slice("--config=".length) : args[index + 1];
		const isMissing = !value || (!inline && value.startsWith("-"));
		index += inline || isMissing ? 1 : 2;
		// `--help` still prints with a `--config` that would be refused.
		if (asksForHelp) continue;

		if (isMissing || configPath !== undefined) {
			const error = isMissing
				? "--config requires a value: --config=<path>."
				: "--config is given twice.";
			return { args: [...args], asksForHelp, error };
		}
		configPath = value;
	}

	return { configPath, args: [...kept, ...args.slice(index)], asksForHelp };
}
