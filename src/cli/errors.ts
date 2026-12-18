import { getErrorMessage } from "hanzio";
import { isTaggedError, type TaggedError } from "../core/errors";
import { cliName, interpolateCliName } from "../core/runtime-flags";

/**
 * A user-facing CLI failure: printed as `❌ message` plus optional hint lines,
 * then exit 1. Throw this instead of calling `process.exit` mid-flow so the
 * command can still release ports, tunnels and host routes on the way out.
 */
export class CliError extends Error implements TaggedError {
	readonly _tag: string = "CliError";
	readonly hints: string[];

	constructor(message: string, hints: string[] = []) {
		super(message);
		this.name = "CliError";
		this.hints = hints;
	}
}

export function toCliError(error: unknown): CliError {
	if (error instanceof AggregateError && error.errors.length > 0) {
		const [primary, ...secondary] = error.errors;
		const cli = toCliError(primary);
		const extraHints = secondary.map(
			(item) =>
				`Cleanup also failed: ${interpolateCliName(getErrorMessage(item))}`,
		);
		return cli instanceof ArgumentsError
			? new ArgumentsError(cli.message, [...cli.hints, ...extraHints])
			: new CliError(cli.message, [...cli.hints, ...extraHints]);
	}
	if (error instanceof CliError) {
		if (cliName() === "buncargo") return error;
		const message = interpolateCliName(error.message);
		const hints = error.hints.map((hint) => interpolateCliName(hint));
		return error instanceof ArgumentsError
			? new ArgumentsError(message, hints)
			: new CliError(message, hints);
	}
	if (isTaggedError(error)) {
		const message = interpolateCliName(error.cliMessage ?? error.message);
		const hints = (error.hints ?? []).map((hint) => interpolateCliName(hint));
		return new CliError(message, hints);
	}
	return new CliError(interpolateCliName(getErrorMessage(error)));
}

/** An argv problem: `runCommand` prints it and exits 1. */
export class ArgumentsError extends CliError {
	override readonly _tag = "ArgumentsError";
}

/** Argv problems: the first as the message, the rest as hints, then where help is. */
export function argumentsError(
	errors: readonly string[],
	command: string,
): ArgumentsError {
	const bin = cliName();
	const helpCommand =
		bin === "buncargo"
			? `bunx buncargo ${command} --help`
			: `${bin} ${command} --help`;
	return new ArgumentsError(errors[0] ?? "Invalid arguments.", [
		...errors.slice(1),
		`Run "${helpCommand}" for options.`,
	]);
}
