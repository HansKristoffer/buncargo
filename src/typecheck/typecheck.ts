import { existsSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { join } from "node:path";
import {
	anySignal,
	getErrorMessage,
	isRecord,
	startTimer,
	sumBy,
} from "hanzio";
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
import { findRootConfigFile } from "../loader/find-config-file";
import { selectChangedWorkspaces, workspaceGraph } from "./changed";
import {
	type CheckOutcome,
	type ConfigTypecheckResult,
	runCheck,
	secondsOf,
	typecheckRootConfig,
} from "./config-typecheck";
import {
	cleanPattern,
	countTypeScriptFiles,
	globMatcher,
	globPaths,
} from "./glob";
import { resolveProjectTsc } from "./project-tsc";
import {
	defaultTypecheckConcurrency,
	isNamed,
	orderForFirstFailure,
	runBounded,
	selectWorkspaces,
	sortByExpectedDuration,
} from "./scheduling";
import { readTypecheckTimings, writeTypecheckTimings } from "./timings";
import {
	type WorkspaceManifest,
	workspaceManifests,
	workspacePatterns,
} from "./workspaces";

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
export interface WorkspaceTypecheckResult extends CheckOutcome {
	/** The workspace path, with `#<script>` for a script other than the first. */
	workspace: string;
	fileCount: number;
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
interface WorkspaceJob {
	/** The workspace, relative to the root. */
	path: string;
	/** What results and timings call it: the path, or `<path>#<script>`. */
	job: string;
	/** How to check it, run in the workspace. */
	command: string[];
}

/** A config entry failing on its own: no directory, or nothing to run there. */
interface IncludeProblem {
	workspace: string;
	message: string;
}

const DEFAULT_SCRIPTS = ["typecheck"];

/** The root dev config's check: what `notRun` and its recorded pass call it. */
const ROOT_CONFIG_JOB = "dev config";

/**
 * How to check each workspace discovery found, then each directory `include`
 * names that it did not.
 *
 * An `include` entry is a promise that something there gets checked, so one
 * that matches nothing, or a directory with neither one of `scripts` nor a
 * `tsconfig.json`, is reported instead of skipped.
 */
function planJobs(
	root: string,
	manifests: readonly WorkspaceManifest[],
	include: readonly string[],
	scripts: readonly string[],
): { jobs: WorkspaceJob[]; problems: IncludeProblem[] } {
	const rootManager = detectPackageManager(root);
	// A workspace's own lockfile (rootless repos) before the root's manager.
	const managerOf = (path: string) =>
		findLockfile(join(root, path))?.manager ?? rootManager;
	// The first configured script keeps the bare path, so a project that adds a
	// script keeps its timings and output.
	const scriptJobs = (path: string, pkg: PackageJson | undefined) => {
		const defined = isRecord(pkg?.scripts) ? pkg.scripts : {};
		return scripts
			.filter((script) => defined[script])
			.map((script) => ({
				path,
				job: script === scripts[0] ? path : `${path}#${script}`,
				command: managerOf(path).runScriptArgs(script),
			}));
	};

	const jobs: WorkspaceJob[] = manifests.flatMap(({ path, pkg }) =>
		scriptJobs(path, pkg),
	);
	const problems: IncludeProblem[] = [];
	const planned = new Set(jobs.map((job) => job.path));
	let tsc: string | undefined;

	for (const entry of include) {
		const directories = globPaths([entry], root, { directories: true });
		if (directories.length === 0) {
			problems.push({
				workspace: entry,
				message: `typecheck.include: "${entry}" matches no directory.`,
			});
		}

		for (const path of directories) {
			if (planned.has(path)) continue;
			planned.add(path);

			const found = scriptJobs(path, readPackageJson(join(root, path)));
			if (found.length > 0) {
				jobs.push(...found);
				continue;
			}
			if (!existsSync(join(root, path, "tsconfig.json"))) {
				const wanted = scripts.map((script) => `"${script}"`).join(" or ");
				problems.push({
					workspace: path,
					message: `typecheck.include: ${path} has no ${wanted} script in a package.json and no tsconfig.json to check.`,
				});
				continue;
			}
			try {
				tsc ??= resolveProjectTsc(root);
				const command = [
					process.execPath,
					tsc,
					"--noEmit",
					"-p",
					"tsconfig.json",
				];
				jobs.push({ path, job: path, command });
			} catch (error) {
				problems.push({ workspace: path, message: getErrorMessage(error) });
			}
		}
	}
	return { jobs, problems };
}

/** Whether `exclude` names a workspace: by path, by glob, or by basename. */
function excluder(exclude: readonly string[]): (path: string) => boolean {
	const names = exclude
		.filter((entry) => !entry.startsWith("!"))
		.map(cleanPattern);
	const negated = exclude
		.filter((entry) => entry.startsWith("!"))
		.map((entry) => cleanPattern(entry.slice(1)));
	const isMatched = globMatcher(names);
	const isNegated = globMatcher(negated);

	return (path) =>
		isNamed(path, names) || (isMatched(path) && !isNegated(path));
}

/** `file.ts(3,7): error` becomes `file.ts:3:7 - error`, which terminals link. */
function formatErrorOutput(output: string): string {
	return output.replace(/\((\d+),(\d+)\):?/g, ":$1:$2 -").trim();
}

/** The line a finished check prints, and its compiler output when it failed. */
function logOutcome(label: string, outcome: CheckOutcome): void {
	if (outcome.reused) {
		const from = describePass(outcome.reused, Date.now());
		console.log(`✅ ${label} reused (${from})`);
		return;
	}

	const seconds = `${outcome.duration.toFixed(2)}s`;
	if (outcome.success) {
		console.log(`✅ ${label} completed in ${seconds}`);
		return;
	}
	console.error(`❌ ${label} failed in ${seconds}`);
	if (outcome.errorOutput) {
		console.error(`\n${formatErrorOutput(outcome.errorOutput)}`);
	}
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
		verbose = true,
		concurrency = defaultTypecheckConcurrency(
			process.env,
			availableParallelism(),
			totalmem(),
		),
		only = [],
		include = [],
		exclude = [],
		scripts = DEFAULT_SCRIPTS,
		changedFiles,
		signal,
		bail = false,
		reuse,
		slot,
	} = options;
	let { includeRootConfig = true } = options;

	const totalElapsed = startTimer();
	const say = (line: string) => {
		if (verbose) console.log(line);
	};
	const complain = (line: string) => {
		if (verbose) console.error(line);
	};

	signal?.throwIfAborted();
	if (!Number.isInteger(concurrency) || concurrency < 1) {
		throw new Error("typecheck concurrency must be a positive integer");
	}

	const manifests = workspaceManifests(
		root,
		workspacePatterns(root, options.patterns),
	);
	const planned = planJobs(root, manifests, include, scripts);
	const isExcluded = excluder(exclude);
	let workspaces = planned.jobs.filter(({ path }) => !isExcluded(path));

	// An `include` entry with nothing to check fails like a workspace would,
	// unless `--only` looks elsewhere.
	const problems = planned.problems
		.filter(({ workspace }) => !isExcluded(workspace))
		.filter(({ workspace }) => only.length === 0 || isNamed(workspace, only))
		.map(({ workspace, message }): WorkspaceTypecheckResult => ({
			workspace,
			duration: 0,
			success: false,
			fileCount: 0,
			errorOutput: message,
		}));
	if (verbose) {
		for (const problem of problems) logOutcome(problem.workspace, problem);
	}

	if (only.length > 0) {
		const { selected, unknown } = selectWorkspaces(workspaces, only);
		if (unknown.length > 0) {
			const known = workspaces.map((workspace) => workspace.path);
			const selectionError = `Unknown workspace${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. Known: ${known.join(", ") || "(none)"}`;
			complain(selectionError);
			return {
				success: false,
				totalDuration: secondsOf(totalElapsed),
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
			workspaceGraph(manifests),
			workspaces.map((workspace) => workspace.path),
		);
		if (selection.kind === "all") {
			say("A root config changed: checking everything.");
		} else {
			const { paths } = selection;
			workspaces = workspaces.filter(({ path }) => paths.includes(path));
			includeRootConfig = false;
			say(
				`Changed workspaces and their dependents: ${paths.join(", ") || "none"}`,
			);
		}
	}

	// Counted after `--only` and `--changed` narrow the set, so only the
	// workspaces that get checked are walked, each once however many scripts
	// check it. Sorted by job, since each script has its own duration.
	const paths = [...new Set(workspaces.map((workspace) => workspace.path))];
	const fileCounts = Object.fromEntries(
		paths.map((path) => [path, countTypeScriptFiles(join(root, path))]),
	);
	const timings = await readTypecheckTimings(root);
	const longestFirst = sortByExpectedDuration(
		workspaces.map((job) => ({ ...job, fileCount: fileCounts[job.path] })),
		timings,
	);
	const schedule = bail
		? orderForFirstFailure(longestFirst, concurrency)
		: longestFirst;
	if (schedule.length > 0) {
		say(
			`Running typecheck across ${paths.length} workspaces with concurrency limit of ${concurrency}...\n`,
		);
	}

	// Read before anything runs: a pass recorded below stands for this tree
	// only when the tree is still the same once the checks have ended.
	const hasChecks = schedule.length > 0 || includeRootConfig;
	const tree = reuse && hasChecks ? treeFingerprint(root) : undefined;
	const passes = tree === undefined ? {} : await readPasses(root);
	const startedAt = Date.now();

	// A failure under `bail` aborts this, and the caller's signal does too.
	const stop = new AbortController();
	const stopSignal = anySignal(signal, stop.signal);

	const passedKeys: string[] = [];
	const reused: RecordedPass[] = [];
	const notRun = new Set<string>();
	const jobs: (() => Promise<void>)[] = [];

	/** Settle a check from a pass on this tree, or queue it. */
	const addCheck = ({
		name,
		label,
		key,
		run,
		settle,
	}: {
		/** What `notRun` calls it. */
		name: string;
		label: string;
		key: string;
		run: () => Promise<CheckOutcome>;
		settle: (outcome: CheckOutcome) => void;
	}) => {
		const pass = reusablePass(passes, key, tree, startedAt);
		if (pass) {
			const outcome = { success: true, duration: 0, reused: pass };
			reused.push(pass);
			settle(outcome);
			if (verbose) logOutcome(label, outcome);
			return;
		}

		notRun.add(name);
		jobs.push(async () => {
			const outcome = await run();
			// Terminated by another check's failure: it has no result of its own.
			if (stopSignal.aborted) return;
			notRun.delete(name);
			settle(outcome);
			if (verbose) logOutcome(label, outcome);
			if (outcome.success) passedKeys.push(key);
			else if (bail) stop.abort();
		});
	};

	let rootConfig: ConfigTypecheckResult | undefined;
	const configFile = includeRootConfig ? findRootConfigFile(root) : null;
	if (configFile) {
		addCheck({
			name: ROOT_CONFIG_JOB,
			label: configFile,
			key: passKey(["typecheck", ROOT_CONFIG_JOB]),
			run: () => typecheckRootConfig(root, configFile, stopSignal),
			settle: (outcome) => {
				rootConfig = { configFile, ...outcome };
			},
		});
	} else if (includeRootConfig) {
		rootConfig = { configFile, success: true, duration: 0 };
	}

	// In schedule order, whichever check ends first.
	const scheduled: (WorkspaceTypecheckResult | undefined)[] = [];
	for (const [i, { path, job, command, fileCount }] of schedule.entries()) {
		const label = fileCount > 0 ? `${job} (${fileCount} files)` : job;
		addCheck({
			name: job,
			label,
			key: passKey(command, path),
			run: () => {
				say(`Running typecheck in ${label}...`);
				return runCheck(command, join(root, path), stopSignal);
			},
			settle: (outcome) => {
				scheduled[i] = { workspace: job, fileCount, ...outcome };
			},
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

	const checked = scheduled.filter((result) => result !== undefined);
	// A check that was terminated or reused has no duration of its own.
	await writeTypecheckTimings(
		root,
		timings,
		checked.filter((result) => !result.reused),
	);

	if (
		reuse &&
		passedKeys.length > 0 &&
		tree !== undefined &&
		treeFingerprint(root) === tree
	) {
		await recordPasses(root, passedKeys, {
			tree,
			at: Date.now(),
			by: reuse.by,
		});
	}

	const results = [...checked, ...problems];
	const totalDuration = secondsOf(totalElapsed);
	const totalFiles = sumBy(paths, (path) => fileCounts[path]);
	const success =
		notRun.size === 0 &&
		results.every((result) => result.success) &&
		(rootConfig?.success ?? true);

	if (schedule.length === 0) {
		say(
			changedFiles
				? "Nothing to typecheck."
				: "No workspaces with typecheck script found.",
		);
	} else {
		if (notRun.size > 0) {
			complain(
				`\nStopped at the first failure; not checked: ${[...notRun].join(", ")}`,
			);
		}
		if (success) {
			const total = results.length + (rootConfig?.configFile ? 1 : 0);
			const summary = reusedSummary(reused, total, Date.now());
			const reusedNote = summary ? `, ${summary}` : "";
			say(
				`\nAll typecheck checks passed! Total time: ${totalDuration}s (${totalFiles} files)${reusedNote}`,
			);
		} else {
			complain(`\nTypecheck failed. Total time: ${totalDuration}s`);
		}
	}

	return {
		success,
		totalDuration,
		totalFiles,
		workspaceCount: paths.length,
		results,
		...(rootConfig ? { rootConfig } : {}),
		...(notRun.size > 0 ? { notRun: [...notRun] } : {}),
	};
}
