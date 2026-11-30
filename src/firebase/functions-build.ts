/**
 * `functionsBuild` for `buncargo/firebase`: the build of the Cloud Functions
 * bundle before the Functions emulator starts, and the watch that builds it
 * again while the emulator runs, reporting each build and the reload that
 * read it as steps of the `firebase` app.
 */

import { relative } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { toError } from "hanzio";
import { formatWarn } from "../core/style";
import type {
	AppConfig,
	ExecOptions,
	ExecResult,
	HookContext,
	IntegrationAppReadyContext,
	ServiceConfig,
} from "../types";
import type { FunctionsReloadTracker } from "./reload-tracker";

/** A command, as a shell line or an argv. */
type Command = string | readonly string[];

/** What runs a functions build: the `beforeServers` context's `exec`. */
export type FunctionsBuildExec = HookContext<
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
	/**
	 * For a one-line step: the last line it printed that names an error,
	 * else its last line. Build tools end on a hint (Nx: "run the command
	 * with --verbose"), with the error a few lines up.
	 */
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

/** Run the functions build, throwing with its output when it fails. */
export async function buildFunctions(
	exec: FunctionsBuildExec,
	build: FirebaseFunctionsBuildOptions,
	command: Command,
	signal: AbortSignal | undefined,
): Promise<void> {
	const execOptions: ExecOptions = {
		cwd: build.cwd,
		env: { ...build.env },
		throwOnError: false,
		...(signal ? { signal } : {}),
	};
	const result = await exec(command, execOptions);
	if (result.exitCode === 0) return;
	throw new FunctionsBuildFailed(command, result);
}

/** The checkout's run state a watch reads and marks. */
interface FunctionsWatchRun {
	readonly reloadTracker: FunctionsReloadTracker;
	/** The rebuild that restarted the suite, reported by its new process. */
	restartedAfterRebuild: string | undefined;
}

/** What a watch of one emulator process works with. */
interface FunctionsWatchInput {
	readonly build: FirebaseFunctionsBuildOptions & {
		watch: NonNullable<FirebaseFunctionsBuildOptions["watch"]>;
	};
	readonly exec: FunctionsBuildExec;
	readonly run: FunctionsWatchRun;
	/** The absolute folder the build writes into, `.env` included; never watched. */
	readonly outputDir: string;
	/** The absolute folder `build.cwd` names. */
	readonly watchDir: string;
	/** Whether the emulators keep their data, so a restart loses nothing. */
	readonly persists: boolean;
	/** Why the emulator will not reload the functions, if it will not. */
	readonly reloadProblem: () => string | undefined;
	/** Write the Functions `.env` again, which an emptying build removed. */
	readonly rewriteEnv: () => void;
}

/**
 * `functionsBuild.watch`: rebuild on change for as long as this emulator
 * process runs (`app.signal`), one build at a time, a change during a build
 * queueing one more. Each build is followed by the `.env`. Its start and end
 * are steps of the `firebase` app (`app.step`), and so is the reload that
 * read its output ("functions reloaded", {@link FunctionsReloadTracker}).
 * Where the emulator cannot see the change (`reloadProblem`), a successful
 * rebuild restarts the suite when its data is kept.
 */
export function watchFunctions(
	app: IntegrationAppReadyContext,
	input: FunctionsWatchInput,
): void {
	const { signal, step } = app;
	if (!signal) return;
	const { build, exec, run } = input;
	const tracker = run.reloadTracker;
	signal.addEventListener("abort", () => tracker.cancel(), { once: true });
	const restartedFor = run.restartedAfterRebuild;
	run.restartedAfterRebuild = undefined;
	if (restartedFor !== undefined && tracker.lastCount !== undefined) {
		step(
			`functions reloaded: ${tracker.lastCount} (${restartedFor}; the suite restarted)`,
		);
	}

	// The build's output, `.env` included, is written into the source
	// folder: watched, every build would start the next.
	const output = relative(input.watchDir, input.outputDir);
	const ignore = [...(build.watch.ignore ?? []), `${output}/**`];

	const watch = build.watch;
	const command = watch.command ?? build.command;
	let running: Promise<void> | undefined;
	// What changed during a build, built next.
	let queued: string | undefined;

	const runBuild = async (reason: string): Promise<void> => {
		const startedAt = Date.now();
		tracker.cancel();
		step(`functions rebuild started (${reason})`);
		try {
			await buildFunctions(exec, build, command, signal);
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
		input.rewriteEnv();
		const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
		step(`functions rebuilt in ${seconds}s (${reason})`);

		if (input.reloadProblem() === undefined) {
			tracker.rebuilt((count) => {
				if (!signal.aborted) step(`functions reloaded: ${count} (${reason})`);
			});
			return;
		}
		if (!input.persists) return;
		// A change during the build: its build restarts the suite, once,
		// with the final bundle. Restarting now would end this watch
		// (`signal`) and drop that change.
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
				{
					failed: true,
				},
			);
		}
	};

	const rebuild = async (reason: string): Promise<void> => {
		if (running) {
			queued ??= reason;
			return;
		}
		running = runBuild(reason);
		await running;
		running = undefined;
		const next = queued;
		queued = undefined;
		if (next !== undefined && !signal.aborted) {
			await rebuild(`${next} during the last build`);
		}
	};

	// Loaded here: the watcher stays off the imports of every config load.
	void import("../core/process/app-watch")
		.then(({ watchApp }) => {
			if (signal.aborted) return;
			watchApp({
				name: app.name,
				dir: input.watchDir,
				config: {
					paths: watch.paths,
					ignore,
					...(watch.debounceMs !== undefined
						? { debounceMs: watch.debounceMs }
						: {}),
				},
				signal,
				onChange: (reason) => void rebuild(reason),
			});
		})
		.catch((error: unknown) => {
			const why = toError(error).message;
			console.warn(
				formatWarn(
					`Functions will not rebuild on change: the watcher did not load (${why}).`,
				),
			);
		});
}
