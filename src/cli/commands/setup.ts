import { getErrorMessage } from "hanzio";
import { containerRuntimeForEnv, isRuntimeUp } from "../../container-runtime";
import { findMonorepoRoot } from "../../core/ports";
import { askChoice, isInteractive } from "../../core/prompt";
import { isCI } from "../../core/runtime-flags";
import { plural } from "../../core/style";
import { internalsOf } from "../../environment/internals";
import type { AnyDevEnvironment, CheckContext, SetupCheck } from "../../types";
import type { CheckResult } from "../checks";
import { BASE_EXITS, defineCommand } from "../command-spec";
import { CliError } from "../errors";
import * as log from "../log";

function printResult(result: CheckResult, isWarning: boolean): void {
	const detail = result.detail ? ` (${result.detail})` : "";
	if (result.ok) log.done(result.check.name);
	else if (isWarning) log.warn(`${result.check.name}${detail}`);
	else log.error(`${result.check.name}${detail}`);
}

/** How a fix is described in the question and the log. */
function fixLabel(check: SetupCheck): string {
	return typeof check.fix === "string"
		? `\`${check.fix}\``
		: (check.fixDescription ?? "the fix");
}

async function applyFix(check: SetupCheck, ctx: CheckContext): Promise<void> {
	if (typeof check.fix === "string") {
		await ctx.env.exec(check.fix, { verbose: true });
		return;
	}

	await check.fix?.(ctx);
}

/** Only `setup` has this one: `dev` and `doctor` look at the runtime themselves. */
function runtimeCheck(env: AnyDevEnvironment): SetupCheck[] {
	if (Object.keys(env.services).length === 0) return [];

	const runtime = containerRuntimeForEnv(env);
	return [
		{
			name: "Container runtime is running",
			check: () => isRuntimeUp(runtime),
			fix: () => runtime.ensureRunning(),
			fixDescription: "start the container runtime",
		},
	];
}

/**
 * Make the checkout ready: every check (core, config, integrations), in order,
 * offering each failing one's fix. Idempotent: a passing checkout changes
 * nothing. Fixes run one at a time in check order, because a later fix may
 * need an earlier one's output.
 *
 * Interactive by default; `--yes` and CI run every fix. A terminal-less run
 * without `--yes` only reports, rather than guessing consent.
 */
async function setup(values: {
	yes: boolean;
	agents: boolean;
}): Promise<number> {
	if (values.agents) {
		const { writeAgentsBlock } = await import("../agents-guide");
		const { path, changed } = writeAgentsBlock(findMonorepoRoot());
		if (changed) log.done(`Updated the buncargo block in ${path}`);
		else log.done(`${path} is up to date`);
		return 0;
	}

	const [
		{ loadDevEnv },
		{ buildCheckContext, describeCheckFailures, isWarning, runChecks },
		{ allChecks },
	] = await Promise.all([
		import("../../loader"),
		import("../checks"),
		import("../core-checks"),
	]);
	const env = await loadDevEnv();
	const internals = internalsOf(env);
	const ctx = buildCheckContext(env, internals);
	const checks = [
		...runtimeCheck(env),
		...allChecks(env, internals.config.setupChecks, {
			egressGuardEnabled: internals.config.egressGuard?.enabled,
			tasks: internals.config.tasks,
		}),
	];
	const autoFix = values.yes || isCI();
	const canAsk = !autoFix && isInteractive();

	const results = await runChecks(checks, ctx);
	for (const result of results) printResult(result, isWarning(result));

	let skipped = 0;
	for (const result of results) {
		const { check } = result;
		if (result.ok || !check.fix) continue;

		const accepted =
			autoFix ||
			(canAsk &&
				(await askChoice(
					[`  Fix "${check.name}": run ${fixLabel(check)}? [Y/n]`],
					[
						{ key: "", value: true },
						{ key: "y", value: true },
						{ key: "yes", value: true },
					],
					false,
				)));
		if (!accepted) {
			skipped++;
			continue;
		}

		log.info(`🔧 ${check.name}: ${fixLabel(check)}`);
		try {
			await applyFix(check, ctx);
		} catch (error) {
			log.error(`Fix for "${check.name}" failed: ${getErrorMessage(error)}`);
		}
	}

	// Checked again rather than trusting the fixes: a fix that exits 0 but
	// leaves the check failing is exactly what setup exists to report.
	const failing = results.filter((result) => !result.ok);
	const after = await runChecks(
		failing.map((result) => result.check),
		ctx,
	);
	const errors = after.filter((result) => !result.ok && !isWarning(result));
	const warnings = after.filter((result) => !result.ok && isWarning(result));

	log.line();
	if (errors.length === 0) {
		const summary =
			warnings.length > 0
				? `Ready, with ${plural(warnings.length, "warning")}.`
				: `All ${checks.length} checks pass.`;
		log.success(summary);
		return 0;
	}

	const headline = `${plural(errors.length, "check")} still failing:`;
	const nextStep =
		skipped > 0 && !canAsk
			? ["Run `bunx buncargo setup --yes` to apply the fixes."]
			: [];
	throw new CliError(headline, [...describeCheckFailures(errors), ...nextStep]);
}

export const setupCommand = defineCommand({
	spec: {
		name: "setup",
		summary: "Run the fix of every failing check",
		flags: {
			yes: {
				kind: "boolean",
				description: "Run every fix without asking (implied in CI)",
			},
			agents: {
				kind: "boolean",
				description:
					"Add or update the buncargo block in AGENTS.md (pointing at `help agents`), then exit",
			},
		},
		examples: [
			{
				command: "bunx buncargo setup",
				description: "Check the checkout and offer each fix",
			},
		],
	},
	exits: { ...BASE_EXITS, 1: "a check still fails, or bad arguments" },
	run: ({ values }) => setup(values),
});
