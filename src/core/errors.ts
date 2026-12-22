/**
 * What buncargo's structured errors share, with zero imports, so CLI error
 * formatting and failure codes recognise them without pulling subsystem
 * modules into the cold-start graph.
 *
 * A deliberate cancellation (`CancelledError`, `RunInterrupted`, `AppStopped`,
 * `PromptInterruptedError`, `CommandSignalError`, `AbortError`) is told apart
 * from a timeout (`DeadlineExceededError`, `CommandTimeoutError`,
 * `TimeoutError`), which is a failure.
 */

/** Machine-readable failure classification values for JSON consumers. */
export const RUN_FAILURE_CODES = [
	"INFISICAL_AUTH_EXPIRED",
	"APP_FAILED",
	"SEED_FAILED",
	"PORT_EXHAUSTED",
	"PROFILE_CONFLICT",
] as const;

/** Machine-readable failure classification value for JSON consumers. */
export type RunFailureCode = (typeof RUN_FAILURE_CODES)[number];

/** Structural contract for structured buncargo errors across subsystems. */
export interface TaggedError extends Error {
	readonly _tag: string;
	readonly failureCode?: RunFailureCode;
	/** Optional CLI-oriented message when `message` targets library callers. */
	readonly cliMessage?: string;
	readonly hints?: readonly string[];
	readonly cancelled?: true;
	readonly timeout?: true;
}

/** Deliberate cancellation of an operation or background task. */
export class CancelledError extends Error implements TaggedError {
	readonly _tag = "Cancelled";
	readonly cancelled = true as const;

	constructor(message = "Operation cancelled", options?: ErrorOptions) {
		super(message, options);
		this.name = "CancelledError";
	}
}

/** Whether `error` carries buncargo's structured `_tag` metadata. */
export function isTaggedError(error: unknown): error is TaggedError {
	return (
		error instanceof Error && "_tag" in error && typeof error._tag === "string"
	);
}

/** Whether `error` represents a timeout rather than deliberate cancellation. */
export function isTimeoutError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	if (error.name === "TimeoutError") return true;
	return isTaggedError(error) && error.timeout === true;
}

/** Native runtime exceptions that indicate a bug rather than an abort reason. */
function isRuntimeDefect(error: unknown): boolean {
	return (
		error instanceof TypeError ||
		error instanceof ReferenceError ||
		error instanceof SyntaxError ||
		error instanceof RangeError ||
		error instanceof EvalError ||
		error instanceof URIError
	);
}

/**
 * Whether `error` represents deliberate cancellation (an interrupt, stop, or
 * abort), explicitly excluding timeouts (`TimeoutError`, `DeadlineExceededError`,
 * `CommandTimeoutError`), runtime defects, and non-cancellation domain errors.
 */
export function isCancellation(error: unknown, signal?: AbortSignal): boolean {
	if (isTimeoutError(error)) return false;
	if (isTaggedError(error)) return error.cancelled === true;
	if (error instanceof Error && error.name === "AbortError") return true;
	const isAbortReason =
		signal?.aborted === true && error !== undefined && error === signal.reason;
	return isAbortReason && !isRuntimeDefect(error);
}
