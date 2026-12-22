import { afterEach, describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isProcessAlive } from "../core/process";
import { removeTempDir, until } from "../core/test-env.testing";
import { loadTypecheckConfig } from "../loader/config-settings";
import { globPaths } from "./glob";
import { runWorkspaceTypecheck } from "./typecheck";

/**
 * Fixtures live inside the repo so `bun run typecheck` resolves the local Bun
 * the same way a real consumer workspace would.
 */
const REPO_ROOT = join(import.meta.dir, "..", "..");
const created: string[] = [];

function makeFixture(): string {
	const dir = mkdtempSync(join(REPO_ROOT, ".typecheck-pool-test-"));
	created.push(dir);
	return dir;
}

function writeSleepingWorkspace(
	root: string,
	relative: string,
	sleepMs: number,
): void {
	const dir = join(root, relative);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "package.json"),
		`${JSON.stringify(
			{
				name: relative.replaceAll("/", "-"),
				scripts: {
					typecheck: `bun -e "await Bun.sleep(${sleepMs})"`,
				},
			},
			null,
			"\t",
		)}\n`,
	);
}

/** A workspace whose typecheck runs `body` with `file` bound to `eventFile`. */
function writeEventWorkspace(
	root: string,
	name: string,
	body: string,
	eventFile: string,
): void {
	const dir = join(root, "apps", name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "check.ts"),
		`import { appendFileSync, readFileSync } from "node:fs"; const file = ${JSON.stringify(eventFile)}; ${body}`,
	);
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({ name, scripts: { typecheck: "bun check.ts" } }),
	);
}

afterEach(() => {
	for (const dir of created.splice(0)) removeTempDir(dir);
});

describe("runWorkspaceTypecheck pool", () => {
	it("overlaps workspaces when concurrency is 2", async () => {
		const root = makeFixture();
		const eventFile = join(root, "events.jsonl");
		// Each check ends only once the other has started: the run can pass
		// only if both are running at the same time.
		for (const [name, peer] of [
			["one", "two"],
			["two", "one"],
		] as const) {
			writeEventWorkspace(
				root,
				name,
				`appendFileSync(file, "${name}-start\\n"); const deadline = Date.now() + 10_000; while (!readFileSync(file, "utf8").includes("${peer}-start") && Date.now() < deadline) await Bun.sleep(5); appendFileSync(file, "${name}-end\\n");`,
				eventFile,
			);
		}

		const result = await runWorkspaceTypecheck({
			root,
			verbose: false,
			includeRootConfig: false,
			concurrency: 2,
		});
		expect(result.success).toBe(true);
		expect(result.workspaceCount).toBe(2);
		const events = readFileSync(eventFile, "utf8").trim().split("\n");
		expect(events.slice(0, 2).sort()).toEqual(["one-start", "two-start"]);
	});

	it("runs one workspace at a time when concurrency is 1", async () => {
		const root = makeFixture();
		const eventFile = join(root, "events.jsonl");
		for (const name of ["one", "two"]) {
			writeEventWorkspace(
				root,
				name,
				`appendFileSync(file, "${name}-start\\n"); await Bun.sleep(100); appendFileSync(file, "${name}-end\\n");`,
				eventFile,
			);
		}

		const result = await runWorkspaceTypecheck({
			root,
			verbose: false,
			includeRootConfig: false,
			concurrency: 1,
		});
		expect(result.success).toBe(true);
		const events = readFileSync(eventFile, "utf8").trim().split("\n");
		const [first, , second] = events.map((event) => event.split("-")[0]);
		expect(events).toEqual([
			`${first}-start`,
			`${first}-end`,
			`${second}-start`,
			`${second}-end`,
		]);
	});

	it("stops the checks it started, process groups included, and starts no more once aborted", async () => {
		const root = makeFixture();
		const pidFile = join(root, "pids");
		// Each check records itself and a child of its own, then waits on it.
		for (const name of ["one", "two"]) {
			writeEventWorkspace(
				root,
				name,
				`const sleeper = Bun.spawn(["sleep", "60"]); appendFileSync(file, process.pid + " " + sleeper.pid + "\\n"); await sleeper.exited;`,
				pidFile,
			);
		}

		const readPids = () =>
			existsSync(pidFile)
				? readFileSync(pidFile, "utf8").trim().split(/\s+/).map(Number)
				: [];

		const controller = new AbortController();
		const run = runWorkspaceTypecheck({
			root,
			verbose: false,
			includeRootConfig: false,
			concurrency: 1,
			signal: controller.signal,
		});
		await until(() => readPids().length === 2, { what: "both checks" });
		controller.abort(new Error("interrupted"));

		await expect(run).rejects.toThrow("interrupted");
		const pids = readPids();
		expect(pids).toHaveLength(2);
		await until(() => pids.every((pid) => !isProcessAlive(pid)), {
			what: "the checks to exit",
		});
	});

	it("fails loudly when --only names an unknown workspace", async () => {
		const root = makeFixture();
		writeSleepingWorkspace(root, "apps/platform", 10);

		const result = await runWorkspaceTypecheck({
			root,
			verbose: false,
			includeRootConfig: false,
			only: ["mobile"],
		});

		expect(result.success).toBe(false);
		expect(result.selectionError).toContain("mobile");
		expect(result.selectionError).toContain("apps/platform");
	});
	it("checks and counts only the workspaces --only names", async () => {
		const root = makeFixture();
		writeSleepingWorkspace(root, "apps/one", 0);
		writeSleepingWorkspace(root, "apps/two", 0);
		writeFileSync(join(root, "apps/one/index.ts"), "export {};");
		writeFileSync(join(root, "apps/two/index.ts"), "export {};");
		writeFileSync(join(root, "apps/two/view.tsx"), "export {};");

		const result = await runWorkspaceTypecheck({
			root,
			verbose: false,
			includeRootConfig: false,
			only: ["two"],
		});

		expect(result.results.map((entry) => entry.workspace)).toEqual([
			"apps/two",
		]);
		expect(result.totalFiles).toBe(2);
	});

	it("counts a workspace's sources without node_modules or dot directories", async () => {
		const root = makeFixture();
		writeSleepingWorkspace(root, "apps/one", 0);
		for (const file of [
			"src/index.ts",
			"src/nested/view.tsx",
			"src/readme.md",
			"node_modules/dep/index.ts",
			".cache/generated.ts",
		]) {
			mkdirSync(join(root, "apps/one", file, ".."), { recursive: true });
			writeFileSync(join(root, "apps/one", file), "export {};");
		}

		const result = await runWorkspaceTypecheck({
			root,
			verbose: false,
			includeRootConfig: false,
		});

		expect(result.totalFiles).toBe(2);
	});

	it("discovers declared workspaces and preserves warm file totals", async () => {
		const root = makeFixture();
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({
				workspaces: { packages: ["components/*", "!components/skip"] },
			}),
		);
		writeSleepingWorkspace(root, "components/one", 0);
		writeSleepingWorkspace(root, "components/skip", 0);
		writeFileSync(join(root, "components/one/index.ts"), "export {};");
		for (let attempt = 0; attempt < 2; attempt++) {
			const result = await runWorkspaceTypecheck({
				root,
				includeRootConfig: false,
				verbose: false,
			});
			expect(result.workspaceCount).toBe(1);
			expect(result.totalFiles).toBe(1);
		}
	});

	it.each([0, -1, 1.5, Infinity, NaN])(
		"rejects invalid library concurrency %s",
		async (concurrency) => {
			await expect(
				runWorkspaceTypecheck({
					root: makeFixture(),
					concurrency,
					verbose: false,
				}),
			).rejects.toThrow("positive integer");
		},
	);

	it("passes a root with no config file, and takes no slot for it", async () => {
		let slots = 0;
		const result = await runWorkspaceTypecheck({
			root: makeFixture(),
			verbose: false,
			slot: async (run) => {
				slots++;
				await run();
			},
		});

		expect(result.success).toBe(true);
		expect(result.rootConfig).toEqual({
			configFile: null,
			success: true,
			duration: 0,
		});
		expect(slots).toBe(0);
	});

	it("includes root compiler execution in the concurrency budget", async () => {
		const root = makeFixture();
		writeSleepingWorkspace(root, "apps/one", 0);
		const eventFile = join(root, "events.jsonl");
		const compilerDir = join(root, "node_modules/typescript/bin");
		mkdirSync(compilerDir, { recursive: true });
		writeFileSync(join(root, "dev.config.ts"), "export default {};");
		const script = (name: string) =>
			`import { appendFileSync } from "node:fs"; const file = ${JSON.stringify(eventFile)}; appendFileSync(file, ${JSON.stringify(`${name}-start\n`)}); await Bun.sleep(100); appendFileSync(file, ${JSON.stringify(`${name}-end\n`)});`;
		writeFileSync(join(compilerDir, "tsc"), script("root"));
		writeFileSync(join(root, "apps/one/check.ts"), script("workspace"));
		writeFileSync(
			join(root, "apps/one/package.json"),
			JSON.stringify({ scripts: { typecheck: "bun check.ts" } }),
		);
		const result = await runWorkspaceTypecheck({
			root,
			concurrency: 1,
			verbose: false,
		});
		expect(result.success).toBe(true);
		expect(readFileSync(eventFile, "utf8").trim().split("\n")).toEqual([
			"root-start",
			"root-end",
			"workspace-start",
			"workspace-end",
		]);
	});
});

describe("typecheck changedFiles", () => {
	it("checks the changed workspace and its dependents, not the rest or the root config", async () => {
		const root = makeFixture();
		writeSleepingWorkspace(root, "packages/shared", 0);
		writeSleepingWorkspace(root, "apps/one", 0);
		writeSleepingWorkspace(root, "apps/two", 0);
		const one = join(root, "apps/one/package.json");
		const pkg = JSON.parse(readFileSync(one, "utf8"));
		writeFileSync(
			one,
			JSON.stringify({ ...pkg, dependencies: { "packages-shared": "*" } }),
		);

		const result = await runWorkspaceTypecheck({
			root,
			verbose: false,
			changedFiles: ["packages/shared/src/index.ts"],
		});

		expect(result.success).toBe(true);
		expect(result.rootConfig).toBeUndefined();
		expect(result.results.map((entry) => entry.workspace).sort()).toEqual([
			"apps/one",
			"packages/shared",
		]);
	});

	it("succeeds without running anything when no workspace changed", async () => {
		const root = makeFixture();
		writeSleepingWorkspace(root, "apps/one", 0);

		const result = await runWorkspaceTypecheck({
			root,
			verbose: false,
			changedFiles: ["README.md"],
		});

		expect(result.success).toBe(true);
		expect(result.results).toEqual([]);
	});
});

/** Makes `root` a repository of its own with one commit of what it holds. */
function commitFixture(root: string): void {
	for (const args of [
		["init", "-q"],
		["add", "."],
		["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "base"],
	]) {
		const result = Bun.spawnSync(["git", ...args], { cwd: root });
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	}
}

describe("typecheck reuse", () => {
	const reuse = { by: "buncargo typecheck --changed" };
	const lines = (file: string) =>
		existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];

	/** One workspace whose check appends a line to a file outside the tree. */
	function fixture(body = "") {
		const root = makeFixture();
		const runs = join(makeFixture(), "runs");
		writeEventWorkspace(
			root,
			"one",
			`appendFileSync(file, "ran\\n"); ${body}`,
			runs,
		);
		commitFixture(root);
		const check = (options: { reuse?: typeof reuse } = { reuse }) =>
			runWorkspaceTypecheck({
				root,
				verbose: false,
				includeRootConfig: false,
				...options,
			});
		return { root, runs, check };
	}

	it("skips a workspace that passed on this exact working tree, and names the run", async () => {
		const { runs, check } = fixture();

		expect((await check()).results[0]?.reused).toBeUndefined();
		const second = await check();

		expect(second.success).toBe(true);
		expect(second.results[0]?.reused?.by).toBe("buncargo typecheck --changed");
		expect(lines(runs)).toHaveLength(1);
	});

	it("checks again once a file changed, staged or not", async () => {
		const { root, runs, check } = fixture();
		await check();

		writeFileSync(join(root, "apps/one/new.ts"), "export const x = 1;\n");
		expect((await check()).results[0]?.reused).toBeUndefined();
		expect(lines(runs)).toHaveLength(2);

		// Staging the same content is the same tree.
		Bun.spawnSync(["git", "add", "-A"], { cwd: root });
		expect((await check()).results[0]?.reused).toBeDefined();
		expect(lines(runs)).toHaveLength(2);
	});

	it("checks again when the caller does not ask for reuse", async () => {
		const { runs, check } = fixture();
		await check();
		await check({});
		expect(lines(runs)).toHaveLength(2);
	});

	it("takes the caller's slot only when a workspace has to be checked", async () => {
		const { root, check } = fixture();
		let slots = 0;
		const slot = async (run: () => Promise<void>) => {
			slots++;
			await run();
		};
		const withSlot = () =>
			runWorkspaceTypecheck({
				root,
				verbose: false,
				includeRootConfig: false,
				reuse,
				slot,
			});

		expect((await withSlot()).success).toBe(true);
		expect(slots).toBe(1);
		// Every pass reused: nothing to queue behind other checkouts for.
		expect((await withSlot()).results[0]?.reused).toBeDefined();
		expect(slots).toBe(1);
		expect((await check({})).success).toBe(true);
	});

	it("never reuses a failure", async () => {
		const { runs, check } = fixture("process.exit(1);");
		expect((await check()).success).toBe(false);
		expect((await check()).success).toBe(false);
		expect(lines(runs)).toHaveLength(2);
	});

	it("does not record a pass on a tree the check itself changed", async () => {
		// The check writes a file, so the tree it finished on is not the one
		// it started on, and its pass stands for neither: with the file gone
		// again the tree is the first one, and nothing passed on it.
		const { root, runs, check } = fixture(
			`await Bun.write(new URL("./generated.ts", import.meta.url), "// generated\\n");`,
		);
		await check();
		rmSync(join(root, "apps/one/generated.ts"));
		await check();
		expect(lines(runs)).toHaveLength(2);
	});

	it("reuses rootConfig passes even when the repository has no workspace scripts", async () => {
		const root = makeFixture();
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({ name: "single-pkg" }),
		);
		writeFileSync(join(root, "dev.config.ts"), "export const ok = 1;\n");
		commitFixture(root);

		const run = () =>
			runWorkspaceTypecheck({
				root,
				verbose: false,
				includeRootConfig: true,
				reuse,
			});
		const first = await run();
		expect(first.success).toBe(true);
		expect(first.rootConfig?.reused).toBeUndefined();

		const second = await run();
		expect(second.success).toBe(true);
		expect(second.rootConfig?.reused).toBeDefined();
	});

	it("globPaths matches recursive patterns without descending into node_modules", () => {
		const root = makeFixture();
		mkdirSync(join(root, "apps/web"), { recursive: true });
		mkdirSync(join(root, "node_modules/pkg/nested"), { recursive: true });
		writeFileSync(join(root, "apps/web/a.ts"), "");
		writeFileSync(join(root, "node_modules/pkg/nested/b.ts"), "");
		expect(globPaths(["**/*.ts"], root)).toEqual(["apps/web/a.ts"]);
	});
});

describe("typecheck bail", () => {
	it("stops at the first failure: the running check is terminated and the rest never start", async () => {
		const root = makeFixture();
		const events = join(root, "events");
		// `slow` holds a slot with a child of its own; `bad` fails once `slow`
		// runs; `later` would start in the slot `bad` frees.
		writeEventWorkspace(
			root,
			"slow",
			`const sleeper = Bun.spawn(["sleep", "60"]); appendFileSync(file, "slow " + process.pid + " " + sleeper.pid + "\\n"); await sleeper.exited;`,
			events,
		);
		writeEventWorkspace(
			root,
			"bad",
			`const deadline = Date.now() + 10_000; while (!(await Bun.file(file).exists()) && Date.now() < deadline) await Bun.sleep(5); process.exit(1);`,
			events,
		);
		writeEventWorkspace(
			root,
			"later",
			`appendFileSync(file, "later\\n");`,
			events,
		);
		// Longest first would start `slow` and `later`; a run that bails starts
		// the shortest beside the longest.
		mkdirSync(join(root, ".buncargo"));
		writeFileSync(
			join(root, ".buncargo/typecheck-timings.json"),
			JSON.stringify({
				version: 1,
				timings: { "apps/slow": 30, "apps/later": 2, "apps/bad": 1 },
			}),
		);

		const result = await runWorkspaceTypecheck({
			root,
			verbose: false,
			includeRootConfig: false,
			concurrency: 2,
			bail: true,
		});

		expect(result.success).toBe(false);
		expect(result.results.map((entry) => entry.workspace)).toEqual([
			"apps/bad",
		]);
		expect(result.notRun?.sort()).toEqual(["apps/later", "apps/slow"]);
		const [event, ...more] = readFileSync(events, "utf8").trim().split("\n");
		expect(more).toEqual([]);
		const pids = (event ?? "").split(" ").slice(1).map(Number);
		expect(pids).toHaveLength(2);
		await until(() => pids.every((pid) => !isProcessAlive(pid)), {
			what: "the checks to exit",
		});
	});

	it("checks every workspace past a failure without it", async () => {
		const root = makeFixture();
		const events = join(root, "events");
		writeEventWorkspace(root, "bad", "process.exit(1);", events);
		writeEventWorkspace(
			root,
			"good",
			`appendFileSync(file, "good\\n");`,
			events,
		);

		const result = await runWorkspaceTypecheck({
			root,
			verbose: false,
			includeRootConfig: false,
			concurrency: 1,
		});

		expect(result.success).toBe(false);
		expect(result.notRun).toBeUndefined();
		expect(readFileSync(events, "utf8")).toBe("good\n");
	});
});

describe("typecheck include and exclude", () => {
	it("checks an included directory with a typecheck script outside discovery", async () => {
		const root = makeFixture();
		writeSleepingWorkspace(root, "apps/one", 0);
		writeSleepingWorkspace(root, "scripts", 0);

		const result = await runWorkspaceTypecheck({
			root,
			verbose: false,
			includeRootConfig: false,
			include: ["scripts"],
		});

		expect(result.success).toBe(true);
		expect(result.results.map((entry) => entry.workspace).sort()).toEqual([
			"apps/one",
			"scripts",
		]);
	});

	it("runs the project's tsc on an included directory that only has a tsconfig.json", async () => {
		const root = makeFixture();
		const calls = join(root, "tsc-calls.jsonl");
		const compilerDir = join(root, "node_modules/typescript/bin");
		mkdirSync(compilerDir, { recursive: true });
		// A stand-in compiler: records how it was run, fails for "broken".
		writeFileSync(
			join(compilerDir, "tsc"),
			`import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + "\\n"); if (process.cwd().endsWith("broken")) { console.log("index.ts(1,7): error TS2322"); process.exit(2); }`,
		);
		for (const dir of ["tools/ok", "tools/broken"]) {
			mkdirSync(join(root, dir), { recursive: true });
			writeFileSync(join(root, dir, "tsconfig.json"), "{}");
		}

		const result = await runWorkspaceTypecheck({
			root,
			verbose: false,
			includeRootConfig: false,
			include: ["tools/*"],
		});

		expect(result.success).toBe(false);
		const byPath = Object.fromEntries(
			result.results.map((entry) => [entry.workspace, entry]),
		);
		expect(byPath["tools/ok"]?.success).toBe(true);
		expect(byPath["tools/broken"]?.success).toBe(false);
		expect(byPath["tools/broken"]?.errorOutput).toContain("TS2322");
		const recorded = readFileSync(calls, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { args: string[] });
		for (const call of recorded) {
			expect(call.args).toEqual(["--noEmit", "-p", "tsconfig.json"]);
		}
	});

	it("checks an included workspace discovery found without a typecheck script", async () => {
		const root = makeFixture();
		const compilerDir = join(root, "node_modules/typescript/bin");
		mkdirSync(compilerDir, { recursive: true });
		writeFileSync(join(compilerDir, "tsc"), "process.exit(1);");
		const dir = join(root, "packages/plain");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "plain" }));
		writeFileSync(join(dir, "tsconfig.json"), "{}");

		const result = await runWorkspaceTypecheck({
			root,
			verbose: false,
			includeRootConfig: false,
			include: ["packages/plain"],
		});

		expect(result.results.map((entry) => entry.workspace)).toEqual([
			"packages/plain",
		]);
		expect(result.success).toBe(false);
	});

	it("fails an include entry that matches nothing or has nothing to check", async () => {
		const root = makeFixture();
		mkdirSync(join(root, "empty"), { recursive: true });

		const result = await runWorkspaceTypecheck({
			root,
			verbose: false,
			includeRootConfig: false,
			include: ["missing", "empty"],
		});

		expect(result.success).toBe(false);
		expect(result.results.map((entry) => entry.errorOutput)).toEqual([
			'typecheck.include: "missing" matches no directory.',
			'typecheck.include: empty has no "typecheck" script in a package.json and no tsconfig.json to check.',
		]);
	});

	it("leaves out excluded workspaces by path, glob or basename", async () => {
		const root = makeFixture();
		for (const path of [
			"apps/one",
			"apps/two",
			"packages/legacy-a",
			"packages/legacy-b",
			"packages/keep",
		]) {
			writeSleepingWorkspace(root, path, 0);
		}

		const result = await runWorkspaceTypecheck({
			root,
			verbose: false,
			includeRootConfig: false,
			exclude: ["apps/one", "packages/legacy-*", "two"],
		});

		expect(result.success).toBe(true);
		expect(result.results.map((entry) => entry.workspace)).toEqual([
			"packages/keep",
		]);
	});
});

describe("typecheck scripts", () => {
	/** A workspace with these scripts, each recording `<dir> <script>`. */
	function writeScriptsWorkspace(
		root: string,
		relative: string,
		scripts: string[],
		eventFile: string,
	): void {
		const dir = join(root, relative);
		mkdirSync(dir, { recursive: true });
		const record = (script: string) =>
			`bun -e 'require("node:fs").appendFileSync(${JSON.stringify(eventFile)}, "${relative} ${script}\\n")'`;
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({
				name: relative.replaceAll("/", "-"),
				scripts: Object.fromEntries(
					scripts.map((script) => [script, record(script)]),
				),
			}),
		);
	}

	it("runs each named script a workspace has as its own job", async () => {
		const root = makeFixture();
		const eventFile = join(root, "events");
		writeScriptsWorkspace(
			root,
			"apps/web",
			["typecheck", "typecheck:e2e", "build"],
			eventFile,
		);
		writeScriptsWorkspace(root, "apps/api", ["typecheck:e2e"], eventFile);

		const result = await runWorkspaceTypecheck({
			root,
			verbose: false,
			includeRootConfig: false,
			scripts: ["typecheck", "typecheck:e2e"],
		});

		expect(result.success).toBe(true);
		expect(result.workspaceCount).toBe(2);
		expect(result.results.map((entry) => entry.workspace).sort()).toEqual([
			"apps/api#typecheck:e2e",
			"apps/web",
			"apps/web#typecheck:e2e",
		]);
		expect(readFileSync(eventFile, "utf8").trim().split("\n").sort()).toEqual([
			"apps/api typecheck:e2e",
			"apps/web typecheck",
			"apps/web typecheck:e2e",
		]);
	});

	it("keeps every script of a workspace --only or --changed selects", async () => {
		const root = makeFixture();
		const eventFile = join(root, "events");
		const scripts = ["typecheck", "typecheck:node"];
		writeScriptsWorkspace(root, "apps/web", scripts, eventFile);
		writeScriptsWorkspace(root, "apps/api", scripts, eventFile);

		const only = await runWorkspaceTypecheck({
			root,
			verbose: false,
			includeRootConfig: false,
			scripts,
			only: ["web"],
		});
		const changed = await runWorkspaceTypecheck({
			root,
			verbose: false,
			includeRootConfig: false,
			scripts,
			changedFiles: ["apps/api/index.ts"],
		});

		expect(only.results.map((entry) => entry.workspace).sort()).toEqual([
			"apps/web",
			"apps/web#typecheck:node",
		]);
		expect(changed.results.map((entry) => entry.workspace).sort()).toEqual([
			"apps/api",
			"apps/api#typecheck:node",
		]);
	});
});

describe("loadTypecheckConfig", () => {
	it("reads the config's typecheck key without building an environment", async () => {
		const root = makeFixture();
		writeFileSync(
			join(root, "dev.config.ts"),
			'export default { projectPrefix: "x", services: {}, typecheck: { include: ["scripts"], exclude: ["legacy"] } };',
		);
		expect(await loadTypecheckConfig(root)).toEqual({
			config: { include: ["scripts"], exclude: ["legacy"] },
			errors: [],
		});
	});

	it("reports an invalid typecheck key", async () => {
		const root = makeFixture();
		writeFileSync(
			join(root, "dev.config.ts"),
			'export default { typecheck: { include: "scripts", workspaces: [] } };',
		);
		expect((await loadTypecheckConfig(root)).errors).toEqual([
			"typecheck.workspaces is not an option (include, exclude, concurrency, groups, scripts)",
			"typecheck.include must be an array of paths or globs relative to the root",
		]);
	});

	it("warns, rather than fails, when the config does not load", async () => {
		const root = makeFixture();
		writeFileSync(join(root, "dev.config.ts"), 'throw new Error("boom");');
		const loaded = await loadTypecheckConfig(root);
		expect(loaded.errors).toEqual([]);
		expect(loaded.warning).toContain("boom");
	});
});
