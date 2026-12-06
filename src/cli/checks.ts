import { getErrorMessage } from "hanzio";
import type {
	AnyDevEnvironment,
	CheckContext,
	ResolvedEgressGuardConfig,
	SetupCheck,
} from "../types";
import { CliError } from "./errors";

/** Build the {@link CheckContext} shared by `dev`, `setup`, and `doctor`. */
export function buildCheckContext(
	env: AnyDevEnvironment,
	internals: {
		activeApps?: ReadonlySet<string>;
		config: { egressGuard?: ResolvedEgressGuardConfig };
	},
): CheckContext {
	return {
		root: env.root,
		env,
		...(internals.activeApps !== undefined
			? { activeApps: internals.activeApps }
			: {}),
		...(internals.config.egressGuard
			? { egressGuard: internals.config.egressGuard }
			: {}),
	};
}

/**
 * One check's result. Only a failure has a severity, resolved from the
 * result's own and then the check's: a passing check is no warning.
 */
export type CheckResult =
	| { check: SetupCheck; ok: true; detail?: string }
	| {
			check: SetupCheck;
			ok: false;
			/** Why it failed: the check's own detail, or what it threw. */
			detail?: string;
			severity: "error" | "warning";
	  };

/**
 * Run checks at once and return every result, in the order given.
 *
 * A check that throws counts as failed: it is a precondition, and one that
 * cannot even be evaluated is not met.
 */
export async function runChecks(
	checks: readonly SetupCheck[],
	ctx: CheckContext,
): Promise<CheckResult[]> {
	return Promise.all(
		checks.map(async (check): Promise<CheckResult> => {
			const failed = (detail?: string, severity?: "error" | "warning") => ({
				check,
				ok: false as const,
				detail,
				severity: severity ?? check.severity ?? "error",
			});

			try {
				const outcome = await check.check(ctx);

				if (typeof outcome === "boolean") {
					return outcome ? { check, ok: true } : failed();
				}

				return outcome.ok
					? { check, ok: true, detail: outcome.detail }
					: failed(outcome.detail, outcome.severity);
			} catch (error) {
				return failed(getErrorMessage(error));
			}
		}),
	);
}

export function isWarning(result: CheckResult): boolean {
	return !result.ok && result.severity === "warning";
}

/** How to fix a failed check, as one line. */
function describeFix(check: SetupCheck): string | undefined {
	if (typeof check.fix === "string") return `run \`${check.fix}\``;

	if (check.fix) {
		return check.fixDescription ?? "`bunx buncargo setup` can fix it";
	}

	return undefined;
}

/** Under a check's name, one detail line each; aligned with a warning's text. */
const DETAIL_INDENT = "     ";

/**
 * Hint lines naming what failed and how to fix it, one per check. A detail
 * of several lines (one per variable, file, …) follows the name on lines of
 * its own rather than in parentheses.
 */
export function describeCheckFailures(
	results: readonly CheckResult[],
): string[] {
	return results.map((result) => {
		const fix = describeFix(result.check);
		const fixed = fix ? `: ${fix}` : "";
		const details = result.detail?.split("\n") ?? [];

		if (details.length > 1) {
			const indented = details.map((line) => `${DETAIL_INDENT}${line}`);
			return [`${result.check.name}${fixed}:`, ...indented].join("\n");
		}

		const reason = result.detail ? ` (${result.detail})` : "";
		return `${result.check.name}${reason}${fixed}`;
	});
}

/** What `buncargo dev` throws when the checkout is not ready to start. */
export function checkFailureError(failures: readonly CheckResult[]): CliError {
	const hints = describeCheckFailures(failures);
	if (failures.some((failure) => failure.check.fix)) {
		hints.push("Or run `bunx buncargo setup` to run every fix.");
	}

	const subject =
		failures.length === 1 ? "A check" : `${failures.length} checks`;
	return new CliError(`${subject} failed before starting:`, hints);
}
