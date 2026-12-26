import { type Dirent, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { chunkArray } from "hanzio";
import { BUILT_IN_CHECK_STEPS } from "../../../config/validation/config-shapes";
import { isRootWideFile } from "../../../typecheck/changed";
import { globMatcher, globPaths } from "../../../typecheck/glob";
import type {
	CheckConfig,
	CheckGateConfig,
	CheckTestAlsoConfig,
} from "../../../types";

export type CheckMode = "changed" | "staged" | "all";

// Chunked so a large change never hits the argument-length limit.
const FILE_CHUNK = 200;

type CheckStepName = (typeof BUILT_IN_CHECK_STEPS)[number];

export interface CommandStep {
	kind: "command";
	/** What `--only`, `--skip` and `--list` call it; chunks share it. */
	name: string;
	/** Shown in the step line: `✓ <label> 1.2s`. */
	label: string;
	command: string[];
	/** Relative to the repository root. */
	cwd?: string;
	/** Run when the step fails, before it runs once more (a gate's `fix`). */
	fix?: string[];
	/** Its output is `bun test`'s, so a failure prints the failed tests. */
	bunTest?: boolean;
	/**
	 * False for a step `check` always runs: a gate whose result depends on more
	 * than the working tree, and the typecheck, which reuses per workspace itself.
	 */
	reuse?: false;
}

interface InlineStepBase {
	name: CheckStepName;
	label: string;
	/** How to run it again by hand. */
	rerun: string;
}

/** A step `check` does itself, with no process. */
export type InlineStep =
	| (InlineStepBase & { kind: "docs" })
	| (InlineStepBase & {
			kind: "bun-version";
			pinned: string;
			/** A mismatch fails the check rather than warns: bun fmt runs. */
			required: boolean;
	  });

export type Step = CommandStep | InlineStep;

/** Tests the change selects that need services, so `check` lists them instead. */
export interface DeferredTests {
	files: string[];
	command: string;
	/** Whether leaving them out fails the check. */
	strict: boolean;
}

export interface CheckPlan {
	steps: Step[];
	deferred?: DeferredTests;
}

/** What the plan is made from, read by the caller. */
export interface CheckFiles {
	/** The changed or staged files, deleted ones included. Empty with `--all`. */
	changed: readonly string[];
	/** The changed files that still exist: what formatters and Biome can read. */
	existing: readonly string[];
	/** The test files the change selects ({@link testsFor}). */
	tests: readonly string[];
}

/** Facts about the repository and this buncargo the plan depends on. */
export interface CheckRepo {
	/** The root has a `biome.json(c)`. */
	biome: boolean;
	/** The version `.bun-version` pins. */
	pinnedBun?: string;
	/** How to run this buncargo: the program and its script, if any. */
	buncargo: readonly string[];
	/** `--base=<ref>`. */
	base?: string;
}

/** How this run goes about the plan: `--keep-going`, `--no-reuse` and `--fix`/`--write`. */
export interface CheckRun {
	/** Run every step, and every workspace's typecheck, past a failure. */
	keepGoing: boolean;
	/** Skip what passed on this exact working tree. */
	reuse: boolean;
	/** Apply formatter, Biome and gate fixes in place (default: read-only). */
	write: boolean;
}

/**
 * The `bun fmt` runs for `check.format`. `--no-script` keeps a repo `fmt`
 * script from running instead; the ignore flags let `files` hold ones bun fmt
 * cannot format.
 */
export function formatCommands(
	format: true | readonly string[],
	files: readonly string[],
	mode: CheckMode,
	write: boolean,
): { label: string; command: string[] }[] {
	const globs = format === true ? [] : format;
	const flags = [
		"bun",
		"fmt",
		"--no-script",
		...(write ? [] : ["--check"]),
		"--ignore-unknown",
		"--no-error-on-unmatched-pattern",
	];
	const label = write ? "bun fmt" : "bun fmt --check";
	if (mode === "all") return [{ label, command: [...flags, ...globs] }];

	const selected = globs.length > 0 ? files.filter(globMatcher(globs)) : files;
	return chunkArray(selected, FILE_CHUNK).map((chunk) => ({
		label: `${label} (${chunk.length} files)`,
		command: [...flags, ...chunk],
	}));
}

/**
 * Whether a step scoped to `patterns` applies to this change. A root-wide
 * file (manifest, lockfile, tsconfig, dev config) touches everything, as it
 * does for `typecheck --changed`, unless `rootWide` is false.
 */
function touches(
	files: readonly string[],
	patterns: readonly string[],
	mode: CheckMode,
	rootWide = true,
): boolean {
	if (mode === "all") return true;
	return (
		(rootWide && files.some(isRootWideFile)) ||
		files.some(globMatcher(patterns))
	);
}

/** The gates this change selects, in config order. */
export function selectGates(
	gates: readonly CheckGateConfig[],
	files: readonly string[],
	mode: CheckMode,
): CheckGateConfig[] {
	return gates.filter(
		(gate) =>
			(mode !== "staged" || gate.staged !== false) &&
			(gate.when === undefined ||
				touches(files, gate.when, mode, gate.rootWide !== false)),
	);
}

function biomeSteps(
	existing: readonly string[],
	mode: CheckMode,
	write: boolean,
): Step[] {
	const writeFlag = write ? ["--write"] : [];
	const label = write ? "biome --write" : "biome";
	if (mode === "all") {
		return [
			{
				kind: "command",
				name: "biome",
				label,
				command: ["bunx", "biome", "check", ...writeFlag],
			},
		];
	}

	return chunkArray(existing, FILE_CHUNK).map((chunk) => ({
		kind: "command",
		name: "biome",
		label: `${label} (${chunk.length} files)`,
		command: [
			"bunx",
			"biome",
			"check",
			...writeFlag,
			"--files-ignore-unknown=true",
			"--no-errors-on-unmatched",
			...chunk,
		],
	}));
}

/** `sh -c '<command> "$@"' sh <files>`: the files as arguments, never re-parsed. */
function withFiles(command: string, files: readonly string[]): string[] {
	return ["sh", "-c", `${command} "$@"`, "sh", ...files.map((f) => `./${f}`)];
}

function testPlan(
	config: CheckConfig,
	tests: readonly string[],
): Pick<CheckPlan, "deferred"> & { step?: Step } {
	const testCommand = config.testCommand ?? "bun test";
	const deferredConfig = config.testDeferred;
	const isDeferred = globMatcher(deferredConfig?.files ?? []);
	const run = tests.filter((test) => !isDeferred(test));
	const deferredFiles = tests.filter(isDeferred);

	const step: Step | undefined =
		run.length > 0
			? {
					kind: "command",
					name: "tests",
					label: `tests (${run.length} files)`,
					command: withFiles(testCommand, run),
					bunTest: /^bunx? test\b/.test(testCommand),
				}
			: undefined;
	if (deferredFiles.length === 0) return { step };

	const deferredCommand = deferredConfig?.command ?? testCommand;
	const shown = deferredFiles.map((file) => `./${file}`).join(" ");
	return {
		step,
		deferred: {
			files: deferredFiles,
			command: `${deferredCommand} ${shown}`,
			strict: deferredConfig?.strict === true,
		},
	};
}

/**
 * What `check` runs for this change, in order: the Bun pin, formatting,
 * Biome, the docs check, the typecheck, the gates and the tests. Pure: the
 * caller reads the files and the repository first.
 */
export function planCheck(
	config: CheckConfig,
	files: CheckFiles,
	mode: CheckMode,
	repo: CheckRepo,
	run: CheckRun,
): CheckPlan {
	if (mode !== "all" && files.changed.length === 0) return { steps: [] };

	const steps: Step[] = [];

	// First, as it is the cheapest, and bun fmt's output depends on it.
	if (repo.pinnedBun) {
		steps.push({
			kind: "bun-version",
			pinned: repo.pinnedBun,
			required: Boolean(config.format),
			name: "bun-version",
			label: `bun ${repo.pinnedBun} (.bun-version)`,
			rerun: "bun --version",
		});
	}

	// Formatting before Biome, so the lint sees the formatted files. From the
	// root: bun fmt skips `.prettierignore` entries only there.
	if (config.format) {
		const formats = formatCommands(
			config.format,
			files.existing,
			mode,
			run.write,
		);
		for (const { label, command } of formats) {
			steps.push({ kind: "command", name: "format", label, command });
		}
	}

	if (repo.biome) steps.push(...biomeSteps(files.existing, mode, run.write));

	const checksDocs =
		config.docs !== false && touches(files.changed, ["**/*.md"], mode);
	if (checksDocs) {
		steps.push({
			kind: "docs",
			name: "docs",
			label: "docs",
			rerun: "buncargo check docs",
		});
	}

	// The typecheck picks the changed workspaces and their dependents, and
	// waits for one of the machine-wide check slots. Staged mode compares the
	// working tree with HEAD. It stops at its first failing workspace when
	// `check` stops at its first failing step.
	const changedRef = mode === "staged" ? "HEAD" : repo.base;
	const changedFlag = changedRef ? `--changed=${changedRef}` : "--changed";
	steps.push({
		kind: "command",
		name: "typecheck",
		label: "typecheck",
		command: [
			...repo.buncargo,
			"typecheck",
			...(mode === "all" ? [] : [changedFlag]),
			...(run.keepGoing ? [] : ["--bail"]),
			...(run.reuse ? [] : ["--no-reuse"]),
		],
		reuse: false,
	});

	for (const gate of selectGates(config.gates ?? [], files.changed, mode)) {
		steps.push({
			kind: "command",
			name: gate.name,
			label: gate.name,
			command: ["sh", "-c", gate.command],
			cwd: gate.cwd,
			fix: gate.fix && run.write ? ["sh", "-c", gate.fix] : undefined,
			reuse: gate.reuse === false ? false : undefined,
		});
	}

	// The tests next to the changed files are a handful: light enough to run
	// without a slot.
	if (mode !== "changed") return { steps };

	const tests = testPlan(config, files.tests);
	if (tests.step) steps.push(tests.step);

	return { steps, deferred: tests.deferred };
}

/** Every name `--only` and `--skip` accept for this config. */
export function stepNames(config: CheckConfig): string[] {
	return [
		...BUILT_IN_CHECK_STEPS,
		...(config.gates ?? []).map((gate) => gate.name),
	];
}

interface StepFilter {
	only?: readonly string[];
	skip?: readonly string[];
}

export function includesStep(filter: StepFilter, name: string): boolean {
	return (
		(filter.only === undefined || filter.only.includes(name)) &&
		!filter.skip?.includes(name)
	);
}

/** The plan with `--only` and `--skip` applied; the deferred tests go with `tests`. */
export function filterPlan(plan: CheckPlan, filter: StepFilter): CheckPlan {
	return {
		steps: plan.steps.filter((step) => includesStep(filter, step.name)),
		deferred: includesStep(filter, "tests") ? plan.deferred : undefined,
	};
}

/** The test files in `folder` whose name continues one of `stems`. */
function testsIn(
	root: string,
	folder: string,
	stems: readonly string[],
): string[] {
	let entries: Dirent[];
	try {
		entries = readdirSync(join(root, folder), { withFileTypes: true });
	} catch (error) {
		// The change deleted the folder.
		const { code } = error as NodeJS.ErrnoException;
		if (code === "ENOENT" || code === "ENOTDIR") return [];
		throw error;
	}

	return entries
		.filter(
			(entry) =>
				!entry.isDirectory() &&
				/\.test\.[jt]sx?$/.test(entry.name) &&
				stems.some((stem) => entry.name.startsWith(`${stem}.`)),
		)
		.map((entry) => folder + entry.name);
}

/**
 * A changed test file, the tests next to a changed source file
 * (`a.ts` → `a.test.ts`, `a.database.test.ts`), and the `testAlso` tests a
 * changed file selects. Paths relative to `root`.
 */
export function testsFor(
	root: string,
	files: readonly string[],
	settings: {
		exclude?: readonly string[];
		also?: readonly CheckTestAlsoConfig[];
	},
): string[] {
	const tests = new Set<string>();
	const stemsByFolder = new Map<string, string[]>();

	for (const file of files) {
		if (/\.test\.[cm]?[jt]sx?$/.test(file)) {
			tests.add(file);
			continue;
		}

		const source = file.match(/^(.*\/)?([^/]+)\.[cm]?[jt]sx?$/);
		if (!source) continue;

		const [, folder = "", stem] = source;
		const stems = stemsByFolder.get(folder) ?? [];
		stems.push(stem);
		stemsByFolder.set(folder, stems);
	}

	for (const [folder, stems] of stemsByFolder) {
		for (const test of testsIn(root, folder, stems)) tests.add(test);
	}

	for (const entry of settings.also ?? []) {
		if (!files.some(globMatcher(entry.when))) continue;

		for (const test of globPaths(entry.tests, root)) tests.add(test);
	}

	const isExcluded = globMatcher(settings.exclude ?? []);
	return [...tests]
		.filter((test) => existsSync(join(root, test)) && !isExcluded(test))
		.sort();
}
