/**
 * Leaf error and outcome taxonomy for buncargo: zero imports, so CLI error
 * formatting, failure classification and resource scopes recognise structured
 * errors without pulling subsystem modules into the cold-start graph.
 *
 * Mirrors Effect's three-way `Cause` split (`Interrupt` | `Fail` | `Die`):
 * - `interrupted`: deliberate cancellation (`CancelledError`, `RunInterrupted`,
 *   `AppStopped`, `PromptInterruptedError`, `CommandSignalError`, `AbortError`).
 *   Timeouts (`DeadlineExceededError`, `CommandTimeoutError`, `TimeoutError`)
 *   are explicitly expected failures, never cancellations.
 * - `expected`: structured domain errors carrying `_tag` (and optional
 *   `failureCode`, `cliMessage`, `hints`), plus timeouts.
 * - `defect`: everything else (unexpected runtime exceptions and bugs).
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

/** Three-way error classification: cancellation, expected domain error, or defect. */
export type ErrorOutcome = "interrupted" | "expected" | "defect";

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
	if (
		signal?.aborted &&
		error !== undefined &&
		error === signal.reason &&
		!isRuntimeDefect(error)
	) {
		return true;
	}
	return false;
}

/** Classify any thrown value into a three-way outcome: interrupted, expected, or defect. */
export function classifyErrorOutcome(
	error: unknown,
	signal?: AbortSignal,
): ErrorOutcome {
	if (isCancellation(error, signal)) return "interrupted";
	if (isTaggedError(error) || isTimeoutError(error)) return "expected";
	return "defect";
}
