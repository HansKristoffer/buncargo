import { getErrorMessage } from "hanzio";
import { isInteractive } from "../core/prompt";
import { isCI } from "../core/runtime-flags";
import type { AnyDevEnvironment, PreflightStep } from "../types";
import { CliError } from "./errors";
import * as log from "./log";

/** A step runs for a start of `apps` when it names none or one of them. */
const runsFor = (step: PreflightStep, apps: readonly string[]) =>
	!step.apps || step.apps.some((app) => apps.includes(app));

/** Run `steps` in order; a step that throws stops the start with its message. */
async function runSteps(
	env: AnyDevEnvironment,
	steps: readonly PreflightStep[],
	interactive: boolean,
	onDone: (step: PreflightStep) => void,
): Promise<void> {
	for (const step of steps) {
		try {
			await step.run({ root: env.root, env, interactive });
		} catch (error) {
			throw new CliError(`${step.name}: ${getErrorMessage(error)}`);
		}
		onDone(step);
	}
}

/**
 * Run the config's and integrations' `preflight` steps, in order, with the
 * real terminal: before the TUI takes the screen, so a step can prompt or
 * run a browser login.
 */
export async function runPreflight(
	env: AnyDevEnvironment,
	configured: readonly PreflightStep[] | undefined,
	selectedApps: readonly string[],
): Promise<void> {
	const steps = (configured ?? []).filter((step) =>
		runsFor(step, selectedApps),
	);
	// A CI job can have a terminal, and still nobody to log in.
	const interactive = isInteractive() && !isCI();
	await runSteps(env, steps, interactive, (step) => log.done(step.name));
}

/**
 * The steps that apps a running `dev` starts late bring and its own start
 * did not run, without a terminal: the TUI owns it. A step that needs one (a
 * login) throws with what to run instead. Returns whether any step ran.
 */
export async function runLatePreflight(
	env: AnyDevEnvironment,
	configured: readonly PreflightStep[] | undefined,
	lateApps: readonly string[],
	startedApps: readonly string[],
): Promise<boolean> {
	const steps = (configured ?? []).filter(
		(step) => runsFor(step, lateApps) && !runsFor(step, startedApps),
	);
	await runSteps(env, steps, false, () => {});
	return steps.length > 0;
}
