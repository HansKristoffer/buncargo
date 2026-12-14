/**
 * `functionsBuild` for `buncargo/firebase`: the build of the Cloud Functions
 * bundle before the Functions emulator starts, and the watch that builds it
 * again while the emulator runs, reporting each build and the reload that
 * read it as steps of the `firebase` app.
 */

import {
	type Dirent,
	readdirSync,
	readFileSync,
	type Stats,
	statSync,
} from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { isRecord, safeJsonParse, toError } from "hanzio";
import { writeFileAtomicSync } from "../core/registry-file";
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

const SKIPPED_WATCH_DIRS = new Set(["node_modules", ".git", ".buncargo"]);
const MAX_HASHED_FILE_BYTES = 2 * 1024 * 1024;
/** Only trust cached file digests for files untouched for at least this long. */
const DIGEST_CACHE_SETTLE_MS = 1000;
const MAX_DIGEST_CACHE_ENTRIES = 20_000;

interface CachedFileDigest {
	readonly size: number;
	readonly mtimeMs: number;
	readonly ctimeMs: number;
	readonly ino: number;
	readonly digest: Uint8Array;
}

const fileDigestCache = new Map<string, CachedFileDigest>();

interface FunctionsBuildStamp {
	readonly fingerprint: string;
	readonly outputDir: string;
}

function toPosixRelative(from: string, to: string): string {
	const rel = relative(from, to);
	return sep === "\\" ? rel.replaceAll("\\", "/") : rel;
}

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function fileContentDigest(
	absPath: string,
	stat: Stats,
	safeBeforeMs: number,
): Uint8Array {
	const settled = stat.mtimeMs < safeBeforeMs && stat.ctimeMs < safeBeforeMs;
	const cached = settled ? fileDigestCache.get(absPath) : undefined;
	const cacheHit =
		cached !== undefined &&
		cached.size === stat.size &&
		cached.mtimeMs === stat.mtimeMs &&
		cached.ctimeMs === stat.ctimeMs &&
		cached.ino === stat.ino;
	if (cacheHit) return cached.digest;

	const digest = new Bun.CryptoHasher("sha256")
		.update(readFileSync(absPath))
		.digest();
	// Only cache files whose timestamps have settled past the filesystem clock
	// granularity window so a same-ms overwrite can never poison later runs.
	if (settled) {
		if (fileDigestCache.size >= MAX_DIGEST_CACHE_ENTRIES) {
			fileDigestCache.clear();
		}
		fileDigestCache.set(absPath, {
			size: stat.size,
			mtimeMs: stat.mtimeMs,
			ctimeMs: stat.ctimeMs,
			ino: stat.ino,
			digest,
		});
	}
	return digest;
}

/**
 * Compute a deterministic fingerprint of `functionsBuild` inputs under
 * `watch.paths` (plus command, cwd, and env). Returns `undefined` when
 * `watch.paths` is unset, because the build inputs are not declared.
 */
export function computeFunctionsBuildFingerprint(input: {
	readonly build: FirebaseFunctionsBuildOptions;
	readonly watchDir: string;
	readonly outputDir: string;
}): string | undefined {
	const watchPaths = input.build.watch?.paths;
	if (!watchPaths?.length) return undefined;

	const outputRel = toPosixRelative(input.watchDir, input.outputDir);
	const ignoreGlobs = [
		...(input.build.watch?.ignore ?? []),
		...(outputRel && !outputRel.startsWith("..") ? [`${outputRel}/**`] : []),
	].map((pattern) => new Bun.Glob(pattern));

	const isIgnored = (relPath: string): boolean => {
		if (relPath === outputRel || relPath.startsWith(`${outputRel}/`)) {
			return true;
		}
		return ignoreGlobs.some((glob) => glob.match(relPath));
	};

	const isIgnoredDir = (relPath: string): boolean =>
		isIgnored(relPath) || isIgnored(`${relPath}/`);

	// Map absPath -> POSIX relPath so overlapping watchPaths deduplicate
	// without recomputing `relative()` during sort or hashing.
	const files = new Map<string, string>();
	const walkDir = (absDir: string, relDir: string): void => {
		let entries: Dirent[];
		try {
			entries = readdirSync(absDir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (SKIPPED_WATCH_DIRS.has(entry.name)) continue;
				if (isIgnoredDir(childRel)) continue;
				walkDir(join(absDir, entry.name), childRel);
			} else if (entry.isFile()) {
				if (isIgnored(childRel)) continue;
				files.set(join(absDir, entry.name), childRel);
			}
		}
	};

	for (const entry of watchPaths) {
		const absPath = resolve(input.watchDir, entry);
		let stat: Stats;
		try {
			stat = statSync(absPath);
		} catch {
			continue;
		}
		const relPath = toPosixRelative(input.watchDir, absPath);
		if (stat.isFile()) {
			if (relPath !== "" && isIgnored(relPath)) continue;
			files.set(absPath, relPath);
		} else if (stat.isDirectory()) {
			if (relPath !== "" && isIgnoredDir(relPath)) continue;
			walkDir(absPath, relPath);
		}
	}

	const sorted = [...files.entries()].sort(([, a], [, b]) =>
		compareCodeUnits(a, b),
	);

	const hasher = new Bun.CryptoHasher("sha256");
	hasher.update(
		JSON.stringify({
			command: input.build.command,
			cwd: input.build.cwd ?? ".",
			env: Object.entries(input.build.env ?? {}).sort(([a], [b]) =>
				compareCodeUnits(a, b),
			),
			outputDir: input.outputDir,
		}),
	);

	const safeBeforeMs = Date.now() - DIGEST_CACHE_SETTLE_MS;
	for (const [absPath, relPath] of sorted) {
		try {
			const stat = statSync(absPath);
			hasher.update(`\0file:${relPath}\0${stat.size}\0`);
			if (stat.size <= MAX_HASHED_FILE_BYTES) {
				hasher.update(fileContentDigest(absPath, stat, safeBeforeMs));
			} else {
				hasher.update(String(stat.mtimeMs));
			}
		} catch {
			return undefined;
		}
	}

	return hasher.digest("hex");
}

/** True when `outputDir` exists and contains at least one built artifact besides `.env`. */
export function hasFunctionsBuildOutput(outputDir: string): boolean {
	try {
		return readdirSync(outputDir).some((name) => name !== ".env");
	} catch {
		return false;
	}
}

export function readFunctionsBuildStamp(
	stampPath: string,
): FunctionsBuildStamp | undefined {
	try {
		const parsed = safeJsonParse(readFileSync(stampPath, "utf8"));
		if (!parsed.ok || !isRecord(parsed.data)) return undefined;
		const { fingerprint, outputDir } = parsed.data;
		if (typeof fingerprint !== "string" || typeof outputDir !== "string") {
			return undefined;
		}
		return { fingerprint, outputDir };
	} catch {
		return undefined;
	}
}

export function writeFunctionsBuildStamp(
	stampPath: string,
	stamp: FunctionsBuildStamp,
): void {
	try {
		writeFileAtomicSync(stampPath, `${JSON.stringify(stamp)}\n`);
	} catch {
		// Best-effort cache stamp: a failed write only causes the next start to rebuild.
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
	/** Refresh the build cache stamp after a successful watch rebuild. */
	readonly onBuildSucceeded?: () => void;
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
		input.onBuildSucceeded?.();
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
