/**
 * `functionsBuild` for `buncargo/firebase`: the build of the Cloud Functions
 * bundle before the Functions emulator starts, and the watch that builds it
 * again while the emulator runs, reporting each build and the reload that
 * read it as steps of the `firebase` app.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { isRecord, toError } from "hanzio";
import { compileIgnoreMatcher, watchApp } from "../core/process/app-watch";
import {
	readJsonDocumentSync,
	writeFileAtomicSync,
} from "../core/registry-file";
import { formatWarn } from "../core/style";
import type {
	AppConfig,
	ExecResult,
	HookContext,
	IntegrationAppReadyContext,
	ServiceConfig,
} from "../types";
import type { FunctionsReloadTracker } from "./reload-tracker";

/** A command, as a shell line or an argv. */
type Command = string | readonly string[];

/** What runs a functions build: the `beforeApp` context's `exec`. */
type FunctionsBuildExec = HookContext<
	Record<string, ServiceConfig>,
	Record<string, AppConfig>
>["exec"];

/** How the Cloud Functions bundle the emulator loads gets built. */
export interface FirebaseFunctionsBuildOptions {
	/**
	 * Builds `functions.source` (`"pnpm exec nx build functions"`). Run from
	 * `cwd` with the run's shared env before the Functions emulator starts,
	 * and before `functionsEnv` writes the `.env`, since a build that empties
	 * its output folder would take the `.env` with it. A failure stops the
	 * run.
	 */
	command: Command;
	/** Directory to run it in, relative to the checkout root. Default: the root. */
	cwd?: string;
	/** Extra variables for the build (`{ NX_DAEMON: "false" }`). */
	env?: Readonly<Record<string, string>>;
	/**
	 * Build again when these change, while the emulator runs (it reloads the
	 * bundle itself). The `.env` is written again after each build.
	 */
	watch?: {
		/** Paths relative to `cwd` (default: the root), watched recursively. */
		paths: readonly string[];
		/** Globs relative to `cwd` that never trigger a build. */
		ignore?: readonly string[];
		/** Quiet time before a build starts. Default: 50 */
		debounceMs?: number;
		/**
		 * The rebuild, when it differs from the first build: one that keeps
		 * its output folder (`--deleteOutputPath=false`) never leaves the
		 * emulator without its bundle. Default: `command`.
		 */
		command?: Command;
	};
}

/** How a command reads in a message. */
function commandLabel(command: Command): string {
	return typeof command === "string" ? command : command.join(" ");
}

/** The last line naming an error, else the last line, without colour codes. */
export function summaryLine(lines: readonly string[]): string | undefined {
	const plain = lines
		.map((line) => stripVTControlCharacters(line).trim())
		.filter(Boolean);
	return plain.findLast((line) => /\berror\b/i.test(line)) ?? plain.at(-1);
}

/** A functions build that exited non-zero; the message ends with its output's tail. */
class FunctionsBuildFailed extends Error {
	readonly exitCode: number;
	/** For a one-line step: build tools end on a hint, the error a few lines up. */
	readonly lastLine: string | undefined;

	constructor(command: Command, result: ExecResult) {
		const output = `${result.stdout}\n${result.stderr}`.trim();
		const lines = output.split("\n");
		const tail = lines.slice(-20).join("\n");
		const failed = `The functions build (\`${commandLabel(command)}\`) exited with ${result.exitCode}. Fix the build, or run it yourself to see all of its output.`;
		super(tail ? `${failed}\n${tail}` : failed);
		this.exitCode = result.exitCode;
		this.lastLine = output ? summaryLine(lines) : undefined;
	}
}

/** How a rebuild failed, in one line. */
function buildFailure(error: unknown): string {
	if (!(error instanceof FunctionsBuildFailed)) return toError(error).message;
	const said = error.lastLine ? `: ${error.lastLine}` : "";
	return `exited with ${error.exitCode}${said}`;
}

/** A checkout's `functionsBuild`: what runs it, and where it reads and writes. */
export interface FunctionsBuildPlan {
	readonly build: FirebaseFunctionsBuildOptions;
	readonly exec: FunctionsBuildExec;
	/** The absolute folder `build.cwd` names. */
	readonly watchDir: string;
	/** The absolute folder the build writes into, `.env` included; never watched. */
	readonly outputDir: string;
	/** Where the inputs of the last build that succeeded are recorded. */
	readonly stampPath: string;
}

/**
 * Run a functions build, throwing with its output when it fails, and record
 * the inputs it read. `fingerprint` is theirs from before the build: an edit
 * made while it runs is not in its output.
 */
async function runBuild(
	plan: FunctionsBuildPlan,
	command: Command,
	fingerprint: string | undefined,
	signal: AbortSignal | undefined,
): Promise<void> {
	const { build, exec, outputDir, stampPath } = plan;
	const result = await exec(command, {
		cwd: build.cwd,
		env: build.env,
		throwOnError: false,
		signal,
	});
	if (result.exitCode !== 0) throw new FunctionsBuildFailed(command, result);
	if (fingerprint === undefined) return;

	try {
		// The fingerprint covers `outputDir`; it is named for a person reading this.
		const stamp = JSON.stringify({ fingerprint, outputDir });
		writeFileAtomicSync(stampPath, `${stamp}\n`);
	} catch {
		// Without a stamp the next start only builds again.
	}
}

/**
 * The build before the emulator starts, skipped while the last one read the
 * same inputs and its output is still there.
 */
export async function buildFunctions(
	plan: FunctionsBuildPlan,
	signal: AbortSignal | undefined,
): Promise<void> {
	const fingerprint = computeFunctionsBuildFingerprint(plan);
	const upToDate =
		fingerprint !== undefined &&
		readJsonDocumentSync(plan.stampPath, isRecord)?.fingerprint ===
			fingerprint &&
		hasBuildOutput(plan.outputDir);
	if (!upToDate) await runBuild(plan, plan.build.command, fingerprint, signal);
}

/** What a build reads and writes, as {@link FunctionsBuildPlan} names it. */
type BuildInputs = Pick<FunctionsBuildPlan, "build" | "watchDir" | "outputDir">;

/**
 * Globs, relative to `watchDir`, of what is no input. The build's output,
 * `.env` included, is written into the source folder: watched, every build
 * would start the next.
 */
function ignoredInputs({ build, watchDir, outputDir }: BuildInputs): string[] {
	const output = relative(watchDir, outputDir);
	return [...(build.watch?.ignore ?? []), `${output}/**`];
}

/**
 * A hash of what `functionsBuild` reads: the files under `watch.paths`, the
 * command, cwd and env. `undefined`, so the build runs, when the inputs are
 * not declared or one could not be read.
 */
export function computeFunctionsBuildFingerprint(
	input: BuildInputs,
): string | undefined {
	const { build, watchDir, outputDir } = input;
	const watchPaths = (build.watch?.paths ?? []).map((path) =>
		resolve(watchDir, path),
	);
	if (watchPaths.length === 0) return undefined;

	const ignored = compileIgnoreMatcher(ignoredInputs(input), []);
	// By name, below a watch path: one declared inside `node_modules` counts.
	const skipped = compileIgnoreMatcher();
	// A set, because watch paths may overlap.
	const files = new Set<string>();
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			// Before descending: an ignored folder can hold thousands of files.
			if (skipped(entry.name) || ignored(relative(watchDir, path))) continue;
			if (entry.isDirectory()) walk(path);
			else if (entry.isFile()) files.add(path);
		}
	};

	const hasher = new Bun.CryptoHasher("sha256");
	hasher.update(
		JSON.stringify({
			command: build.command,
			cwd: build.cwd ?? ".",
			env: Object.entries(build.env ?? {}).sort(),
			outputDir,
		}),
	);

	try {
		for (const path of watchPaths) {
			// The watched folder itself (`""`) counts, whatever the globs say.
			if (path !== watchDir && ignored(relative(watchDir, path))) continue;
			const stat = statSync(path, { throwIfNoEntry: false });
			if (stat?.isDirectory()) walk(path);
			else if (stat?.isFile()) files.add(path);
		}
		for (const path of [...files].sort()) {
			const content = readFileSync(path);
			hasher.update(`\0file:${path}\0${content.length}\0`).update(content);
		}
	} catch {
		return undefined;
	}
	return hasher.digest("hex");
}

/** True when `outputDir` exists and contains at least one built artifact besides `.env`. */
function hasBuildOutput(outputDir: string): boolean {
	try {
		return readdirSync(outputDir).some((name) => name !== ".env");
	} catch {
		return false;
	}
}

/** The checkout's run state a watch reads and marks. */
interface FunctionsWatchRun {
	readonly reloadTracker: FunctionsReloadTracker;
	/** The rebuild that restarted the suite, reported by its new process. */
	restartedAfterRebuild: string | undefined;
}

/** What a watch of one emulator process works with. */
interface FunctionsWatchInput {
	readonly plan: FunctionsBuildPlan;
	readonly run: FunctionsWatchRun;
	/** Whether the emulators keep their data, so a restart loses nothing. */
	readonly persists: boolean;
	/** Why the emulator will not reload the functions, if it will not. */
	readonly reloadProblem: () => string | undefined;
	/** Write the Functions `.env` again, which an emptying build removed. */
	readonly rewriteEnv: () => void;
}

/**
 * `functionsBuild.watch`: rebuild on change while this emulator process runs
 * (`app.signal`), one build at a time, a change during a build queueing one
 * more. Builds and the reloads that read them are steps of the `firebase`
 * app. Where the emulator cannot see the change (`reloadProblem`), a rebuild
 * restarts the suite when its data is kept.
 */
export function watchFunctions(
	app: IntegrationAppReadyContext,
	input: FunctionsWatchInput,
): void {
	const { signal, step } = app;
	const { plan, run } = input;
	const { watch } = plan.build;
	if (!signal || signal.aborted || !watch) return;
	const tracker = run.reloadTracker;
	signal.addEventListener("abort", () => tracker.cancel(), { once: true });
	const restartedFor = run.restartedAfterRebuild;
	run.restartedAfterRebuild = undefined;
	if (restartedFor !== undefined && tracker.lastCount !== undefined) {
		step(
			`functions reloaded: ${tracker.lastCount} (${restartedFor}; the suite restarted)`,
		);
	}

	const command = watch.command ?? plan.build.command;
	let building = false;
	// What changed during a build, built next.
	let queued: string | undefined;

	const buildOnce = async (reason: string): Promise<void> => {
		const startedAt = Date.now();
		tracker.cancel();
		step(`functions rebuild started (${reason})`);
		try {
			const fingerprint = computeFunctionsBuildFingerprint(plan);
			await runBuild(plan, command, fingerprint, signal);
			input.rewriteEnv();
		} catch (error) {
			if (signal.aborted) return;
			step(`functions rebuild failed (${reason}): ${buildFailure(error)}`, {
				failed: true,
			});
			// The output's tail, which the one-line step leaves out.
			if (error instanceof FunctionsBuildFailed) {
				console.warn(formatWarn(error.message));
			}
			return;
		}
		if (signal.aborted) return;
		const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
		step(`functions rebuilt in ${seconds}s (${reason})`);

		if (input.reloadProblem() === undefined) {
			tracker.rebuilt((count) => {
				if (!signal.aborted) step(`functions reloaded: ${count} (${reason})`);
			});
			return;
		}
		if (!input.persists) return;
		// Its build restarts the suite, with the final bundle; restarting now
		// would end this watch (`signal`) and drop that change.
		if (queued !== undefined) return;
		run.restartedAfterRebuild = reason;
		try {
			const restarted = await app.restart(
				"functions rebuilt; its watcher cannot see this checkout",
			);
			if (!restarted) run.restartedAfterRebuild = undefined;
		} catch (error) {
			run.restartedAfterRebuild = undefined;
			// A respawn that fails ends this app, never the run.
			step(
				`firebase restart after the rebuild failed: ${toError(error).message}`,
				{ failed: true },
			);
		}
	};

	const rebuild = async (reason: string): Promise<void> => {
		if (building) {
			queued ??= reason;
			return;
		}
		building = true;
		await buildOnce(reason);
		building = false;
		const next = queued;
		queued = undefined;
		if (next !== undefined && !signal.aborted) {
			await rebuild(`${next} during the last build`);
		}
	};

	try {
		watchApp({
			name: app.name,
			dir: plan.watchDir,
			config: {
				paths: watch.paths,
				ignore: ignoredInputs(plan),
				debounceMs: watch.debounceMs,
			},
			signal,
			onChange: (reason) => void rebuild(reason),
		});
	} catch (error) {
		// Such as the machine's inotify limit: no reason to fail a ready suite.
		const why = `Functions will not rebuild on change: ${toError(error).message}`;
		console.warn(formatWarn(why));
	}
}
