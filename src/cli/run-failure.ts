import { PortBlockExhaustedError } from "../core/port-exhaustion";
import { AppFailure } from "../core/process/app-lifecycle";
import type { AppStateDetail } from "../core/process/run-output";
import { cliName, interpolateCliName } from "../core/runtime-flags";
import { InfisicalLoginError } from "../core/secrets/errors";
import { SeedFailedError } from "../environment/seed-startup";
import { toCliError } from "./errors";

/** Machine-readable failure classification values for JSON consumers. */
export const RUN_FAILURE_CODES = [
	"INFISICAL_AUTH_EXPIRED",
	"APP_FAILED",
	"SEED_FAILED",
	"PORT_EXHAUSTED",
	"PROFILE_CONFLICT",
] as const;

/** Machine-readable failure classification for JSON consumers. */
type RunFailureCode = (typeof RUN_FAILURE_CODES)[number];

/**
 * Why a dev run failed, as one block at the end of its output.
 *
 * Agents read `dev | tail`, so the cause cannot sit above a long warning or
 * be left out (a failed seeder, an app's `MISSING_SECRETS`). The block names
 * what failed in one line, shows that step's last lines, the setup checks
 * that warned, and what to run next.
 */
export interface RunFailure {
	/** Machine-readable code for common actionable failure classes. */
	code?: RunFailureCode;
	/** What failed, in one line, naming the app, the seed or the step. */
	cause: string;
	/** Whose output {@link output} is: an app, `seed`. */
	step?: string;
	/** That step's last lines of output. */
	output: readonly string[];
	/** The error's own hints, then the setup checks that warned on this run. */
	hints: readonly string[];
	/** What to run next, each naming its command. */
	next: readonly string[];
}

/** How many of the failing step's last lines the block shows. */
export const FAILURE_OUTPUT_LINES = 20;

/** What the dev flow knows when it fails, filled in as it goes. */
export interface DevFailureContext {
	/** The setup checks that warned before the start, as printed then. */
	setupHints: string[];
	/** The run's app output, once its apps were spawned. */
	output?: {
		tail(app: string): readonly string[];
		readonly states: ReadonlyMap<string, AppStateDetail>;
	};
}

/** The warnings of the setup checks, each line indented under a header. */
function setupHintLines(setupHints: readonly string[]): string[] {
	if (setupHints.length === 0) return [];
	const lines = setupHints.flatMap((hint) => hint.split("\n"));
	return [
		"Setup checks that warned before the start:",
		...lines.map((line) => `  ${line}`),
	];
}

/** The app an error is about: the one it names, else the one that failed. */
function failedApp(
	error: unknown,
	states: ReadonlyMap<string, AppStateDetail>,
): string | undefined {
	if (error instanceof AppFailure) return error.app;
	return [...states.keys()].find((app) => states.get(app)?.state === "failed");
}

function classifyFailureCode(
	error: unknown,
	app: string | undefined,
): RunFailureCode | undefined {
	if (error instanceof InfisicalLoginError) return "INFISICAL_AUTH_EXPIRED";
	if (error instanceof PortBlockExhaustedError) return "PORT_EXHAUSTED";
	if (error instanceof SeedFailedError) return "SEED_FAILED";
	if (error instanceof AppFailure || app !== undefined) return "APP_FAILED";
	return undefined;
}

/** The block for an error that ended a dev run. */
export function describeDevFailure(
	error: unknown,
	context: DevFailureContext,
): RunFailure {
	const setup = setupHintLines(context.setupHints);
	if (error instanceof SeedFailedError) {
		const cause = `The seed failed with exit code ${error.exitCode}: \`${error.command}\``;
		return describeSeedFailure(cause, error.tail, setup);
	}

	// As `bin.ts` prints any other failure: a secrets error carries its fix.
	const { message, hints: ownHints } = toCliError(error);
	const [cause = "The run failed.", ...rest] = message.split("\n");
	const { output } = context;
	const app = output && failedApp(error, output.states);
	const code = classifyFailureCode(error, app);
	if (!output || app === undefined) {
		return {
			...(code ? { code } : {}),
			cause,
			output: rest,
			hints: [...ownHints, ...setup],
			next: [],
		};
	}

	return {
		...(code ? { code } : {}),
		cause,
		step: app,
		output: [...rest, ...output.tail(app)].slice(-FAILURE_OUTPUT_LINES),
		hints: [...ownHints, ...setup],
		next: [`\`${cliName()} logs ${app}\` has its whole output`],
	};
}

/** The block for a failed seed; `next` comes before the way to rerun it. */
export function describeSeedFailure(
	cause: string,
	output: readonly string[],
	hints: readonly string[],
	next: readonly string[] = [],
): RunFailure {
	return {
		code: "SEED_FAILED",
		cause,
		step: "seed",
		output: output.slice(-FAILURE_OUTPUT_LINES),
		hints,
		next: [
			...next,
			`fix it, then \`${cliName()} dev --seed\` runs only the seed again`,
		],
	};
}

/**
 * The block for an app that never came up while the rest of the run went on
 * (it is parked, not fatal).
 */
export function describeAppFailure(input: {
	app: string;
	reason: string;
	tail: readonly string[];
	setupHints: readonly string[];
}): RunFailure {
	const { app } = input;
	const bin = cliName();
	return {
		code: "APP_FAILED",
		cause: `${app} did not come up: ${input.reason}`,
		step: app,
		output: input.tail.slice(-FAILURE_OUTPUT_LINES),
		hints: setupHintLines(input.setupHints),
		next: [
			`\`${bin} logs ${app}\` has its whole output; \`${bin} restart ${app}\` starts it again`,
		],
	};
}

/**
 * The block as an error line and the hint lines under it. Multi-line hints
 * (a check's per-variable details) keep their own lines.
 */
export function formatRunFailure(failure: RunFailure): {
	message: string;
	hints: string[];
} {
	const hints: string[] = [];

	if (failure.output.length > 0) {
		const whose = failure.step ? ` of ${failure.step}` : "";
		hints.push(`Last lines${whose}:`);
		for (const line of failure.output) hints.push(`  ${line}`);
	}
	for (const hint of failure.hints) {
		hints.push(...interpolateCliName(hint).split("\n"));
	}
	for (const command of failure.next) {
		hints.push(`Next: ${interpolateCliName(command)}`);
	}

	return { message: interpolateCliName(failure.cause), hints };
}
