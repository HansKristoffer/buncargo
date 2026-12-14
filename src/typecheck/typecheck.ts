import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { getErrorMessage, isRecord, startTimer, sumBy } from "hanzio";
import {
	describePass,
	passKey,
	type RecordedPass,
	readPasses,
	recordPasses,
	reusablePass,
	reusedSummary,
	treeFingerprint,
} from "../core/check-passes";
import {
	detectPackageManager,
	findLockfile,
	type PackageJson,
	readPackageJson,
} from "../core/package-manager";
import { execAsync } from "../core/process";
import { readWorkspaceGraph, selectChangedWorkspaces } from "./changed";
import {
	type ConfigTypecheckResult,
	passedRootConfig,
	typecheckRootConfig,
} from "./config-typecheck";
import { countTypeScriptFiles, globPaths } from "./glob";
import { resolveProjectTsc } from "./project-tsc";
import {
	defaultTypecheckConcurrency,
	orderForFirstFailure,
	runBounded,
	selectWorkspaces,
	sortWorkspacesByExpectedDuration,
} from "./scheduling";
import { readTypecheckTimings, writeTypecheckTimings } from "./timings";
import { workspaceManifests, workspacePatterns } from "./workspaces";

/** Options for {@link runWorkspaceTypecheck}. */
export interface WorkspaceTypecheckOptions {
	/** Root directory to search from (defaults to cwd) */
	root?: string;
	/**
	 * Glob patterns for workspaces to check (defaults to `package.json`
	 * `workspaces`, then `pnpm-workspace.yaml`, then apps/*, packages/*, modules)
	 */
	patterns?: string[];
	/** Maximum concurrent typecheck processes (defaults from CPUs / CI / env) */
	concurrency?: number;
	/** Print output to console (defaults to true) */
	verbose?: boolean;
	/** Also typecheck the root dev config, which belongs to no workspace (defaults to true) */
	includeRootConfig?: boolean;
	/** Restrict to these workspace paths or basenames */
	only?: string[];
	/**
	 * More directories to check, relative to the root (globs allowed): the
	 * config's `typecheck.include`. Each runs its `typecheck` script, else
	 * `tsc --noEmit -p tsconfig.json`.
	 */
	include?: readonly string[];
	/** Workspaces to leave out: paths, globs or basenames (`typecheck.exclude`) */
	exclude?: readonly string[];
	/**
	 * The `package.json` scripts that check a workspace, each run as its own
	 * job (`typecheck.scripts`). Default: `["typecheck"]`.
	 */
	scripts?: readonly string[];
	/**
	 * Check only what these files can break (paths relative to `root`): their
	 * workspaces and the workspaces depending on those. A root manifest,
	 * lockfile, tsconfig or dev config among them checks everything.
	 */
	changedFiles?: readonly string[];
	/**
	 * Cancels the run: the checks it started are terminated, process group and
	 * all, none is started after, and the promise rejects with the abort reason.
	 */
	signal?: AbortSignal;
	/**
	 * Stop at the first check that fails: the ones still running are
	 * terminated, the rest never start, and the result lists them in `notRun`.
	 */
	bail?: boolean;
	/**
	 * Skip a check that passed on this exact working tree within the last half
	 * hour, and record this run's passes for the next one. `by` is what a later
	 * run calls this one (`buncargo typecheck --changed`).
	 */
	reuse?: { by: string };
	/**
	 * Runs the checks inside it, when any has to run: the CLI's machine-wide
	 * check slot. A run that reuses every pass never waits for one.
	 */
	slot?: (run: () => Promise<void>) => Promise<void>;
}

/** Result of a single workspace typecheck. */
export interface WorkspaceTypecheckResult {
	/** The workspace path, with `#<script>` for a script other than the first. */
	workspace: string;
	duration: number;
	success: boolean;
	fileCount: number;
	errorOutput?: string;
	/** Set when it did not run: the pass on the same tree it stands on. */
	reused?: RecordedPass;
}

/** Overall result of running typechecks across all workspaces. */
export interface TypecheckResult {
	success: boolean;
	totalDuration: number;
	totalFiles: number;
	workspaceCount: number;
	results: WorkspaceTypecheckResult[];
	/** Present when the root dev config was checked */
	rootConfig?: ConfigTypecheckResult;
	/** Set when `--only` named a workspace that does not exist */
	selectionError?: string;
	/** With `bail`: the checks a failure stopped or kept from starting. */
	notRun?: string[];
}

/** One job of the pool: a workspace and one way to check it. */
interface Workspace {
	path: string;
	/** What results and timings call it: the path, or `<path>#<script>`. */
	job: string;
	fileCount: number;
	/** How to check it, run in the workspace. */
	command: string[];
}

const DEFAULT_SCRIPTS = ["typecheck"];

/** The root dev config's check: what `notRun` and its recorded pass call it. */
const ROOT_CONFIG_JOB = "dev config";

/**
 * The jobs for a workspace's scripts. The first configured script keeps the
 * bare path, so a project that adds a script keeps its timings and output.
 */
function scriptJobs(
	path: string,
	present: readonly string[],
	scripts: readonly string[],
	runScriptArgs: (workspacePath: string, script: string) => string[],
): Workspace[] {
	return present.map((script) => ({
		path,
		job: script === scripts[0] ? path : `${path}#${script}`,
		fileCount: 0,
		command: runScriptArgs(path, script),
	}));
}

/** `file.ts(3,7): error` becomes `file.ts:3:7 - error`, which terminals link. */
function formatErrorOutput(output: string): string {
	return output.replace(/\((\d+),(\d+)\):?/g, ":$1:$2 -").trim();
}

function workspaceLabel(workspace: string, fileCount: number): string {
	return fileCount > 0 ? `${workspace} (${fileCount} files)` : workspace;
}

async function runSingleTypecheck(
	{ path, job: workspace, fileCount, command }: Workspace,
	root: string,
	verbose: boolean,
	signal: AbortSignal | undefined,
): Promise<WorkspaceTypecheckResult> {
	const elapsed = startTimer();
	if (verbose) {
		console.log(
			`Running typecheck in ${workspaceLabel(workspace, fileCount)}...`,
		);
	}

	const result = await execAsync(
		command,
		join(root, path),
		{},
		{ throwOnError: false, signal },
	);

	const duration = Number((elapsed() / 1000).toFixed(2));
	const success = result.exitCode === 0;
	const parts = success
		? []
		: [result.stdout.trim(), result.stderr.trim()].filter(Boolean);
	const errorOutput = parts.length > 0 ? parts.join("\n") : undefined;

	return { workspace, duration, success, fileCount, errorOutput };
}

/** Which of `scripts` the workspace's `package.json` defines, in that order. */
function presentScripts(
	pkg: PackageJson | undefined,
	scripts: readonly string[],
): string[] {
	const defined = pkg && isRecord(pkg.scripts) ? pkg.scripts : {};
	return scripts.filter((script) => Boolean(defined[script]));
}

/** A config entry failing on its own: no directory, or nothing to run there. */
interface IncludeProblem {
	workspace: string;
	message: string;
}

/**
 * The directories `include` names, and how to check each. Unlike discovery,
 * an entry is a promise that something there gets checked, so one that
 * matches nothing, or a directory with neither a `typecheck` script nor a
 * `tsconfig.json`, is reported instead of skipped.
 */
async function resolveIncludedWorkspaces(
	include: readonly string[],
	root: string,
	scripts: readonly string[],
	runScriptArgs: (workspacePath: string, script: string) => string[],
): Promise<{ workspaces: Workspace[]; problems: IncludeProblem[] }> {
	const workspaces: Workspace[] = [];
	const problems: IncludeProblem[] = [];
	const seen = new Set<string>();
	let tsc: string | undefined;

	for (const entry of include) {
		const pattern = entry.replace(/^\.\//, "").replace(/\/$/, "") || ".";
		const directories =
			pattern === "."
				? ["."]
				: globPaths([pattern], root, { directories: true });
		if (directories.length === 0) {
			problems.push({
				workspace: entry,
				message: `typecheck.include: "${entry}" matches no directory.`,
			});
			continue;
		}
		for (const path of directories.sort()) {
			if (seen.has(path)) continue;
			seen.add(path);
			const present = presentScripts(
				readPackageJson(join(root, path)),
				scripts,
			);
			if (present.length > 0) {
				workspaces.push(...scriptJobs(path, present, scripts, runScriptArgs));
			} else if (existsSync(join(root, path, "tsconfig.json"))) {
				try {
					tsc ??= await resolveProjectTsc(root);
				} catch (error) {
					problems.push({
						workspace: path,
						message: getErrorMessage(error),
					});
					continue;
				}
				workspaces.push({
					path,
					job: path,
					fileCount: 0,
					command: [process.execPath, tsc, "--noEmit", "-p", "tsconfig.json"],
				});
			} else {
				problems.push({
					workspace: path,
					message: `typecheck.include: ${path} has no ${scripts.map((script) => `"${script}"`).join(" or ")} script in a package.json and no tsconfig.json to check.`,
				});
			}
		}
	}
	return { workspaces, problems };
}

/** The workspace paths `exclude` names: by path, by glob, or by basename. */
function excludedPaths(
	exclude: readonly string[],
	candidatePaths: readonly string[],
): Set<string> {
	const excluded = new Set<string>();
	if (exclude.length === 0 || candidatePaths.length === 0) return excluded;
	const normalize = (entry: string) =>
		entry.replace(/^\.\//, "").replace(/\/+$/, "");
	const positivePatterns = exclude
		.filter((entry) => !entry.startsWith("!"))
		.map(normalize);
	const positiveGlobs = positivePatterns.map(
		(pattern) => new Bun.Glob(pattern),
	);
	const negatedGlobs = exclude
		.filter((entry) => entry.startsWith("!"))
		.map((entry) => new Bun.Glob(normalize(entry.slice(1))));

	for (const path of candidatePaths) {
		const isNamed =
			positivePatterns.includes(path) ||
			positivePatterns.includes(basename(path));
		const matchesGlob =
			positiveGlobs.some((glob) => glob.match(path)) &&
			!negatedGlobs.some((glob) => glob.match(path));
		if (isNamed || matchesGlob) excluded.add(path);
	}

	return excluded;
}

async function discoverWorkspaces(
	patterns: string[],
	root: string,
	selection: {
		include?: readonly string[];
		exclude?: readonly string[];
		scripts: readonly string[];
	},
): Promise<{ workspaces: Workspace[]; problems: IncludeProblem[] }> {
	const rootManager = detectPackageManager(root);
	const workspaceManagers = new Map<
		string,
		ReturnType<typeof detectPackageManager>
	>();
	const runScriptArgs = (workspacePath: string, script: string) => {
		const cached = workspaceManagers.get(workspacePath);
		if (cached) return cached.runScriptArgs(script);
		const abs = join(root, workspacePath);
		// Prefer a workspace's own lockfile/packageManager (rootless repos),
		// falling back to the root checkout's detected manager.
		const detected =
			findLockfile(abs) !== undefined ? detectPackageManager(abs) : rootManager;
		workspaceManagers.set(workspacePath, detected);
		return detected.runScriptArgs(script);
	};
	const seen = new Set<string>();
	const candidates: Workspace[] = [];
	for (const { path, pkg } of workspaceManifests(root, patterns)) {
		if (seen.has(path)) continue;
		seen.add(path);
		candidates.push(
			...scriptJobs(
				path,
				presentScripts(pkg, selection.scripts),
				selection.scripts,
				runScriptArgs,
			),
		);
	}

	// The config's own entries, after discovery: a directory both found and
	// listed is checked once.
	const included = await resolveIncludedWorkspaces(
		selection.include ?? [],
		root,
		selection.scripts,
		runScriptArgs,
	);
	for (const workspace of included.workspaces) {
		if (seen.has(workspace.path)) continue;
		candidates.push(workspace);
	}
	for (const workspace of included.workspaces) seen.add(workspace.path);

	const excluded = excludedPaths(selection.exclude ?? [], [
		...candidates.map((workspace) => workspace.path),
		...included.problems.map((problem) => problem.workspace),
	]);
	return {
		workspaces: candidates.filter((workspace) => !excluded.has(workspace.path)),
		problems: included.problems.filter(
			(problem) => !excluded.has(problem.workspace),
		),
	};
}

/** The line a finished check prints, and its compiler output when it failed. */
function logCheckResult(
	label: string,
	result: Pick<
		WorkspaceTypecheckResult,
		"reused" | "success" | "duration" | "errorOutput"
	>,
): void {
	if (result.reused) {
		const from = describePass(result.reused, Date.now());
		console.log(`✅ ${label} reused (${from})`);
		return;
	}

	const icon = result.success ? "✅" : "❌";
	const log = result.success ? console.log : console.error;
	log(
		`${icon} ${label} ${result.success ? "completed" : "failed"} in ${result.duration.toFixed(2)}s`,
	);
	if (!result.success && result.errorOutput) {
		console.error(`\n${formatErrorOutput(result.errorOutput)}`);
	}
}

function logWorkspaceResult(
	result: WorkspaceTypecheckResult,
	verbose: boolean,
): void {
	if (!verbose) return;
	logCheckResult(workspaceLabel(result.workspace, result.fileCount), result);
}

function logRootConfigResult(
	rootConfig: ConfigTypecheckResult,
	verbose: boolean,
): void {
	if (!verbose || !rootConfig.configFile) return;
	logCheckResult(rootConfig.configFile, rootConfig);
}

/**
 * Run TypeScript typechecks across every workspace that defines one of
 * `scripts` (default `typecheck`), the `include` directories, and the root
 * dev config.
 *
 * @example
 * ```typescript
 * const result = await runWorkspaceTypecheck({ verbose: true })
 * if (!result.success) {
 *   console.error('Typecheck failed')
 *   process.exit(1)
 * }
 * ```
 */
export async function runWorkspaceTypecheck(
	options: WorkspaceTypecheckOptions = {},
): Promise<TypecheckResult> {
	const {
		root = process.cwd(),
		patterns: overridePatterns,
		verbose = true,
		only,
		include,
		exclude,
		changedFiles,
		signal,
		bail = false,
		reuse,
		slot,
		scripts = DEFAULT_SCRIPTS,
	} = options;
	let includeRootConfig = options.includeRootConfig ?? true;
	const concurrency = options.concurrency ?? defaultTypecheckConcurrency();

	const totalElapsed = startTimer();

	signal?.throwIfAborted();
	if (!Number.isInteger(concurrency) || concurrency < 1) {
		throw new Error("typecheck concurrency must be a positive integer");
	}
	const patterns = workspacePatterns(root, overridePatterns);
	let rootConfig: ConfigTypecheckResult | undefined;

	const timings = await readTypecheckTimings(root);
	const discovered = await discoverWorkspaces(patterns, root, {
		include,
		exclude,
		scripts,
	});
	let workspaces = discovered.workspaces;
	// An `include` entry with nothing to check fails like a workspace would,
	// unless `--only` looks elsewhere.
	const problemResults: WorkspaceTypecheckResult[] = discovered.problems
		.filter(
			(problem) =>
				!only?.length ||
				only.some(
					(name) =>
						problem.workspace === name || basename(problem.workspace) === name,
				),
		)
		.map((problem) => ({
			workspace: problem.workspace,
			duration: 0,
			success: false,
			fileCount: 0,
			errorOutput: problem.message,
		}));
	for (const result of problemResults) logWorkspaceResult(result, verbose);

	if (only && only.length > 0) {
		const { selected, unknown } = selectWorkspaces(workspaces, only);
		if (unknown.length > 0) {
			const known = workspaces.map((workspace) => workspace.path);
			const selectionError = `Unknown workspace${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. Known: ${known.join(", ") || "(none)"}`;
			if (verbose) {
				console.error(selectionError);
			}
			return {
				success: false,
				totalDuration: Number((totalElapsed() / 1000).toFixed(2)),
				totalFiles: 0,
				workspaceCount: 0,
				results: [],
				selectionError,
			};
		}
		workspaces = selected;
	}

	if (changedFiles) {
		const selection = selectChangedWorkspaces(
			changedFiles,
			readWorkspaceGraph(root, patterns),
			workspaces.map((workspace) => workspace.path),
		);
		if (selection.kind === "workspaces") {
			workspaces = workspaces.filter((workspace) =>
				selection.paths.includes(workspace.path),
			);
			includeRootConfig = false;
		}
		if (verbose) {
			console.log(
				selection.kind === "all"
					? "A root config changed: checking everything."
					: `Changed workspaces and their dependents: ${selection.paths.join(", ") || "none"}`,
			);
		}
	}

	// Counted after `--only` and `--changed` narrow the set, so only the
	// workspaces that get checked are walked, each once however many scripts
	// check it. Sorted by job, since each script has its own duration.
	const fileCounts = new Map<string, number>();
	const countFiles = (path: string) => {
		const count =
			fileCounts.get(path) ?? countTypeScriptFiles(join(root, path));
		fileCounts.set(path, count);
		return count;
	};
	workspaces = sortWorkspacesByExpectedDuration(
		workspaces.map((workspace) => {
			const fileCount = countFiles(workspace.path);
			return {
				path: workspace.job,
				fileCount,
				workspace: { ...workspace, fileCount },
			};
		}),
		timings,
	).map((ranked) => ranked.workspace);
	if (bail) workspaces = orderForFirstFailure(workspaces, concurrency);
	const workspaceCount = fileCounts.size;

	if (workspaces.length === 0 && !includeRootConfig) {
		signal?.throwIfAborted();
		if (verbose) {
			console.log(
				changedFiles
					? "Nothing to typecheck."
					: "No workspaces with typecheck script found.",
			);
		}
		return {
			success: problemResults.length === 0,
			totalDuration: Number((totalElapsed() / 1000).toFixed(2)),
			totalFiles: 0,
			workspaceCount: 0,
			results: problemResults,
		};
	}

	if (verbose && workspaces.length > 0) {
		console.log(
			`Running typecheck across ${workspaceCount} workspaces with concurrency limit of ${concurrency}...\n`,
		);
	}

	// Read before anything runs: a pass recorded below stands for this tree
	// only when the tree is still the same once the checks have ended.
	const tree = reuse ? treeFingerprint(root) : undefined;
	const passes = reuse ? await readPasses(root) : {};
	const startedAt = Date.now();
	const passOf = (key: string) => reusablePass(passes, key, tree, startedAt);

	// A failure under `bail` aborts this, and the caller's signal does too.
	const stop = new AbortController();
	const stopSignal = signal
		? AbortSignal.any([signal, stop.signal])
		: stop.signal;
	const stopOnFailure = (success: boolean) => {
		if (!success && bail) stop.abort();
	};

	// In schedule order, whichever check ends first.
	const scheduled: (WorkspaceTypecheckResult | undefined)[] = [];
	const passedKeys: string[] = [];
	const reused: RecordedPass[] = [];
	const notRun = new Set<string>();
	const jobs: (() => Promise<void>)[] = [];
	if (includeRootConfig) {
		const rootConfigKey = passKey(["typecheck", ROOT_CONFIG_JOB]);
		const pass = passOf(rootConfigKey);
		if (pass) {
			reused.push(pass);
			rootConfig = { ...passedRootConfig(root), reused: pass };
			logRootConfigResult(rootConfig, verbose);
		} else {
			notRun.add(ROOT_CONFIG_JOB);
			jobs.push(async () => {
				const result = await typecheckRootConfig({
					root,
					verbose: false,
					signal: stopSignal,
				});
				// Terminated by another check's failure: it has no result of its own.
				if (stopSignal.aborted) return;
				notRun.delete(ROOT_CONFIG_JOB);
				rootConfig = result;
				if (result.success && result.configFile) passedKeys.push(rootConfigKey);
				logRootConfigResult(result, verbose);
				stopOnFailure(result.success);
			});
		}
	}
	for (const [i, workspace] of workspaces.entries()) {
		const key = passKey(workspace.command, workspace.path);
		const pass = passOf(key);
		if (pass) {
			reused.push(pass);
			const result: WorkspaceTypecheckResult = {
				workspace: workspace.job,
				duration: 0,
				success: true,
				fileCount: workspace.fileCount,
				reused: pass,
			};
			scheduled[i] = result;
			logWorkspaceResult(result, verbose);
			continue;
		}
		notRun.add(workspace.job);
		jobs.push(async () => {
			const result = await runSingleTypecheck(
				workspace,
				root,
				verbose,
				stopSignal,
			);
			if (stopSignal.aborted) return;
			notRun.delete(workspace.job);
			scheduled[i] = result;
			if (result.success) passedKeys.push(key);
			logWorkspaceResult(result, verbose);
			stopOnFailure(result.success);
		});
	}

	// The checks resolve once their processes are gone, so a cancelled or
	// failed run rejects only after it has stopped everything it started.
	const runJobs = () => runBounded(jobs, concurrency, stopSignal);
	try {
		await (slot && jobs.length > 0 ? slot(runJobs) : runJobs());
	} catch (error) {
		// A `bail` stop is this run's own; anything else is the caller's.
		if (signal?.aborted || !stop.signal.aborted) throw error;
	}

	const results = scheduled.filter((result) => result !== undefined);
	// A check that was terminated or reused has no duration of its own.
	await writeTypecheckTimings(
		root,
		timings,
		results.filter((result) => !result.reused),
	);

	if (reuse && tree !== undefined && treeFingerprint(root) === tree) {
		await recordPasses(root, passedKeys, {
			tree,
			at: Date.now(),
			by: reuse.by,
		});
	}

	const totalDuration = Number((totalElapsed() / 1000).toFixed(2));
	const totalFiles = sumBy([...fileCounts.values()], (count) => count);
	results.push(...problemResults);
	const success =
		notRun.size === 0 &&
		results.every((r) => r.success) &&
		(rootConfig?.success ?? true);

	if (verbose) {
		if (workspaces.length === 0) {
			console.log(
				changedFiles
					? "Nothing to typecheck."
					: "No workspaces with typecheck script found.",
			);
		} else {
			if (notRun.size > 0) {
				console.error(
					`\nStopped at the first failure; not checked: ${[...notRun].join(", ")}`,
				);
			}
			if (success) {
				const checked = results.length + (rootConfig?.configFile ? 1 : 0);
				const summary = reusedSummary(reused, checked, Date.now());
				const reusedNote = summary ? `, ${summary}` : "";
				console.log(
					`\nAll typecheck checks passed! Total time: ${totalDuration}s (${totalFiles} files)${reusedNote}`,
				);
			} else {
				console.error(`\nTypecheck failed. Total time: ${totalDuration}s`);
			}
		}
	}

	return {
		success,
		totalDuration,
		totalFiles,
		workspaceCount,
		results,
		...(rootConfig ? { rootConfig } : {}),
		...(notRun.size > 0 ? { notRun: [...notRun] } : {}),
	};
}
