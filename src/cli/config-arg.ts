/**
 * Extract `--config <path>` / `--config=<path>` from CLI argv before command
 * dispatch, so every command accepts it before the command name, and built-in
 * non-forwarding commands also accept it after the command name without
 * leaking past `--` or colliding with forwarded/integration flags.
 */

export interface ExtractedConfigFlag {
	readonly configPath?: string;
	readonly args: string[];
	readonly asksForHelp: boolean;
	readonly error?: string;
}

export interface ExtractConfigOptions {
	/**
	 * Whether a command name is a built-in CLI command (defaults to accepting
	 * any non-forwarding command). Unknown / integration commands only accept
	 * leading `--config` before the command name so their own `--config` flag
	 * is never stolen.
	 */
	readonly isBuiltInCommand?: (name: string) => boolean;
}

/**
 * Built-in commands whose arguments include free-form tokens or child-command
 * flags where a trailing `--config` belongs to the forwarded payload.
 */
const FORWARD_CONFIG_COMMANDS = new Set(["prisma", "send", "exec", "run"]);

function takeConfigAt(
	args: readonly string[],
	index: number,
):
	| { matched: false }
	| { matched: true; nextIndex: number; value?: string; error?: string } {
	const arg = args[index];
	if (arg === undefined) return { matched: false };

	if (arg === "--config") {
		const next = args[index + 1];
		if (next === undefined || next === "" || next.startsWith("-")) {
			return {
				matched: true,
				nextIndex: index + 1,
				error: "--config requires a value: --config=<path>.",
			};
		}
		return { matched: true, nextIndex: index + 2, value: next };
	}

	if (arg.startsWith("--config=")) {
		const value = arg.slice("--config=".length);
		if (value === "") {
			return {
				matched: true,
				nextIndex: index + 1,
				error: "--config requires a value: --config=<path>.",
			};
		}
		return { matched: true, nextIndex: index + 1, value };
	}

	return { matched: false };
}

export function extractConfigFlag(
	args: readonly string[],
	options: ExtractConfigOptions = {},
): ExtractedConfigFlag {
	const topSeparator = args.indexOf("--");
	const topEnd = topSeparator === -1 ? args.length : topSeparator;
	const asksForHelp = args
		.slice(0, topEnd)
		.some((arg) => arg === "--help" || arg === "-h");

	let configPath: string | undefined;
	let index = 0;

	// Leading `--config` before the command name (`buncargo --config foo.ts dev`).
	while (index < topEnd) {
		const taken = takeConfigAt(args, index);
		if (!taken.matched) break;
		if (asksForHelp) {
			index = taken.nextIndex;
			continue;
		}
		if (taken.error) {
			return { args: [...args], asksForHelp, error: taken.error };
		}
		if (configPath !== undefined) {
			return {
				args: [...args],
				asksForHelp,
				error: "--config is given twice.",
			};
		}
		configPath = taken.value;
		index = taken.nextIndex;
	}

	const rest = args.slice(index);
	const command = rest[0];
	const isBuiltIn =
		command !== undefined &&
		(options.isBuiltInCommand ? options.isBuiltInCommand(command) : true);
	if (
		command === undefined ||
		!isBuiltIn ||
		FORWARD_CONFIG_COMMANDS.has(command)
	) {
		return { configPath, args: rest, asksForHelp };
	}

	const separator = rest.indexOf("--");
	const ownEnd = separator === -1 ? rest.length : separator;

	const kept: string[] = [command];
	for (let i = 1; i < ownEnd;) {
		const taken = takeConfigAt(rest, i);
		if (!taken.matched) {
			const current = rest[i];
			if (current !== undefined) kept.push(current);
			i += 1;
			continue;
		}
		if (asksForHelp) {
			i = taken.nextIndex;
			continue;
		}
		if (taken.error) {
			return { args: rest, asksForHelp, error: taken.error };
		}
		if (configPath !== undefined) {
			return {
				args: rest,
				asksForHelp,
				error: "--config is given twice.",
			};
		}
		configPath = taken.value;
		i = taken.nextIndex;
	}

	if (separator !== -1) kept.push(...rest.slice(separator));
	return { configPath, args: kept, asksForHelp };
}
