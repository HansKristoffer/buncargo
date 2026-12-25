import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getErrorMessage, startTimer } from "hanzio";
import type { RecordedPass } from "../core/check-passes";
import { execAsync } from "../core/process";
import { STATE_DIRNAME } from "../core/state-paths";
import { resolveProjectTsc } from "./project-tsc";

/** What one check came to. */
export interface CheckOutcome {
	success: boolean;
	/** Seconds, to the hundredth. */
	duration: number;
	/** What a failed check printed. */
	errorOutput?: string;
	/** Set when it did not run: the pass on the same tree it stands on. */
	reused?: RecordedPass;
}

/** Result of typechecking the root dev config. */
export interface ConfigTypecheckResult extends CheckOutcome {
	/** Config file that was checked, relative to the root, or null if none exists */
	configFile: string | null;
}

/** What a {@link startTimer} timer reads, in seconds to the hundredth. */
export function secondsOf(elapsed: () => number): number {
	return Number((elapsed() / 1000).toFixed(2));
}

/** Run one check's command to its end; `signal` terminates it. */
export async function runCheck(
	command: readonly string[],
	cwd: string,
	signal: AbortSignal,
): Promise<CheckOutcome> {
	const elapsed = startTimer();
	const { exitCode, stdout, stderr } = await execAsync(
		command,
		cwd,
		{},
		{ throwOnError: false, signal },
	);
	const duration = secondsOf(elapsed);
	if (exitCode === 0) return { success: true, duration };

	const printed = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
	return { success: false, duration, errorOutput: printed || undefined };
}

/**
 * Where the generated tsconfig lands. Inside the repo so that `node_modules`,
 * `typeRoots` and any `extends` target resolve the way they would for a
 * hand-written config.
 */
const GENERATED_TSCONFIG = join(
	STATE_DIRNAME,
	"config-typecheck.tsconfig.json",
);

/**
 * Options for a repo without a root `tsconfig.json`. Leaves `types` unset:
 * naming `["bun"]` would fail on a repo without `@types/bun`.
 */
const FALLBACK_COMPILER_OPTIONS = {
	target: "esnext",
	module: "preserve",
	moduleResolution: "bundler",
	strict: true,
	skipLibCheck: true,
	allowImportingTsExtensions: true,
	resolveJsonModule: true,
} as const;

/**
 * Write the tsconfig used to check the config file on its own. It extends a
 * root `tsconfig.json`, whose `paths` or `verbatimModuleSyntax` the config may
 * rely on.
 */
function writeGeneratedTsconfig(root: string, configFile: string): string {
	const hasRootTsconfig = existsSync(join(root, "tsconfig.json"));
	const tsconfig = {
		...(hasRootTsconfig ? { extends: "../tsconfig.json" } : {}),
		compilerOptions: {
			...(hasRootTsconfig ? {} : FALLBACK_COMPILER_OPTIONS),
			noEmit: true,
			// A shared tsbuildinfo would make this check skip its own input.
			incremental: false,
		},
		files: [join("..", configFile)],
		include: [],
		exclude: [],
	};

	const tsconfigPath = join(root, GENERATED_TSCONFIG);
	try {
		mkdirSync(dirname(tsconfigPath), { recursive: true });
		writeFileSync(tsconfigPath, `${JSON.stringify(tsconfig, null, "\t")}\n`);
	} catch (error) {
		throw new Error(
			`Could not write ${GENERATED_TSCONFIG}: ${getErrorMessage(error)}`,
		);
	}
	return tsconfigPath;
}

/**
 * Typecheck the root dev config, which belongs to no workspace, so
 * {@link runWorkspaceTypecheck} never reaches it.
 */
export async function typecheckRootConfig(
	root: string,
	configFile: string,
	signal: AbortSignal,
): Promise<CheckOutcome> {
	try {
		const tsconfigPath = writeGeneratedTsconfig(root, configFile);
		const command = [
			process.execPath,
			resolveProjectTsc(root),
			"-p",
			tsconfigPath,
		];
		return await runCheck(command, root, signal);
	} catch (error) {
		return {
			success: false,
			duration: 0,
			errorOutput: getErrorMessage(error),
		};
	}
}
