import { describe, expect, it } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
	type EnvOverrides,
	NOT_CI,
	useTempDirs,
} from "../../../core/test-env.testing";
import { runCli } from "../../cli.testing";
import type { CheckPlanJson } from "../../json-documents";

/**
 * `buncargo check` from the real `bin.ts`, in a throwaway git repository
 * whose `dev.config.ts` holds only a `check` key. The change is untracked
 * files against `--base=HEAD`.
 */

const tempDir = useTempDirs();

function git(root: string, ...args: string[]) {
	const result = Bun.spawnSync(
		["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args],
		{ cwd: root },
	);
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

/** A committed repo with this check config, then `changed` written on top. */
function repo(check: unknown, changed: Record<string, string>): string {
	const root = tempDir("buncargo-check-cli-");
	writeFileSync(
		join(root, "dev.config.ts"),
		`export default { check: ${JSON.stringify(check)} };\n`,
	);
	git(root, "init", "-q");
	git(root, "add", ".");
	git(root, "commit", "-qm", "base");
	for (const [file, content] of Object.entries(changed)) {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), content);
	}
	return root;
}

/** On a developer's machine: in CI `check` prints workflow commands and reuses nothing. */
function check(root: string, args: string[], env: EnvOverrides = {}) {
	return runCli(root, ["check", ...args], {
		env: { ...NOT_CI, NO_COLOR: "1", ...env },
	});
}

const PASSING_TEST = `import { it } from "bun:test"; it("ok", () => {});\n`;

describe("check --list", () => {
	const gates = [
		{ name: "codegen", command: "true" },
		{ name: "i18n", command: "true", when: ["locales/**"] },
	];

	it("prints every step the change selects, and --only and --skip filter them", () => {
		const root = repo({ gates }, { "src/a.ts": "", "src/a.test.ts": "" });
		const names = (args: string[]) => {
			const base = args.includes("--all") ? [] : ["--base=HEAD"];
			const result = check(root, [...base, "--list", "--json", ...args]);
			expect(result.exitCode).toBe(0);
			const plan = JSON.parse(result.stdout) as CheckPlanJson;
			// CheckPlanJson: a key may be added, never dropped.
			expect(Object.keys(plan).sort()).toEqual([
				"deferredTests",
				"mode",
				"steps",
			]);
			return plan.steps.map((step) => step.name);
		};

		expect(names([])).toEqual(["typecheck", "codegen", "tests"]);
		expect(names(["--only=codegen,tests"])).toEqual(["codegen", "tests"]);
		expect(names(["--skip=typecheck"])).toEqual(["codegen", "tests"]);
		expect(names(["--skip=typecheck", "--all"])).toEqual([
			"docs",
			"codegen",
			"i18n",
		]);
	});

	it("selects a gate by a staged file whose name git quotes", () => {
		const root = repo({ gates }, { "locales/blåbær.json": "{}" });
		git(root, "add", ".");

		const result = check(root, ["--staged", "--list", "--json"]);

		const plan = JSON.parse(result.stdout) as CheckPlanJson;
		expect(plan.steps.map((step) => step.name)).toContain("i18n");
	});

	it("rejects a step name that is neither built in nor a gate", () => {
		const root = repo({ gates }, { "src/a.ts": "" });
		const result = check(root, ["--only=lint"]);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("Unknown check step: lint");
		expect(result.stderr).toContain("codegen, i18n");
	});

	it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
		"does not scan a test directory when the tests step is filtered out",
		() => {
			const testAlso = [{ when: ["src/**"], tests: ["locked/*.test.ts"] }];
			const root = repo(
				{ testAlso },
				{
					"src/a.ts": "",
					"locked/extra.test.ts": "",
					".gitignore": "locked/\n",
				},
			);
			chmodSync(join(root, "locked"), 0o000);

			const list = ["--base=HEAD", "--list", "--json"];
			const enabled = check(root, [...list, "--only=tests"]);
			expect(enabled.exitCode).toBe(1);
			expect(enabled.stderr).toContain("locked");

			for (const filter of ["--skip=tests", "--only=typecheck"]) {
				const result = check(root, [...list, filter]);
				expect(result.exitCode).toBe(0);
				const plan = JSON.parse(result.stdout) as CheckPlanJson;
				expect(plan.steps.map((step) => step.name)).toEqual(["typecheck"]);
				expect(plan.deferredTests).toBeNull();
			}
		},
	);
});

describe("check testDeferred", () => {
	const changed = {
		"src/a.ts": "",
		"src/a.test.ts": PASSING_TEST,
		// Would fail without its database, which is why it is deferred.
		"src/a.database.test.ts": `import { it } from "bun:test"; it("db", () => { throw new Error("no database"); });\n`,
	};
	const deferred = {
		files: ["**/*.database.test.ts"],
		command: "bunx buncargo ci -- bun test",
	};

	it("runs the other tests, names the deferred file's command and passes", () => {
		const root = repo({ testDeferred: deferred }, changed);
		const result = check(root, ["--base=HEAD", "--skip=typecheck"]);
		expect(result.stdout).toContain("✓ tests (1 files)");
		expect(result.stdout).toEndWith(
			"  - 1 test file not run, they need services: bunx buncargo ci -- bun test ./src/a.database.test.ts\nPASS\n",
		);
		expect(result.exitCode).toBe(0);
	});

	it("fails with strict", () => {
		const root = repo({ testDeferred: { ...deferred, strict: true } }, changed);
		const result = check(root, ["--base=HEAD", "--skip=typecheck"]);
		expect(result.stdout).toEndWith("\nFAIL: tests\n");
		expect(result.exitCode).toBe(1);
	});
});

describe("check read-only default and --fix / --write", () => {
	it("never mutates files or runs gate fixes unless --fix or --write is passed", () => {
		const unformatted = "export const a=1\n";
		const gates = [
			{ name: "codegen", command: "test -f generated", fix: "touch generated" },
		];
		const root = repo({ format: true, gates }, { "src/a.ts": unformatted });

		const readOnly = check(root, [
			"--base=HEAD",
			"--skip=typecheck",
			"--keep-going",
		]);
		expect(readOnly.exitCode).toBe(1);
		expect(existsSync(join(root, "generated"))).toBe(false);
		expect(readFileSync(join(root, "src/a.ts"), "utf8")).toBe(unformatted);

		const fixed = check(root, ["--base=HEAD", "--skip=typecheck", "--fix"]);
		expect(fixed.exitCode).toBe(0);
		expect(existsSync(join(root, "generated"))).toBe(true);
		expect(readFileSync(join(root, "src/a.ts"), "utf8")).not.toBe(unformatted);
		expect(fixed.stdout).toContain("✓ codegen");
		expect(fixed.stdout).toEndWith("PASS\n");
	});

	it("accepts --write as an alias for --fix and rejects combining with --staged", () => {
		const gates = [
			{ name: "codegen", command: "test -f generated", fix: "touch generated" },
		];
		const root = repo({ gates }, { "src/a.ts": "" });

		const staged = check(root, ["--staged", "--fix"]);
		expect(staged.exitCode).toBe(1);
		expect(staged.stderr).toContain("cannot be combined with --staged");

		const written = check(root, ["--base=HEAD", "--skip=typecheck", "--write"]);
		expect(written.exitCode).toBe(0);
		expect(existsSync(join(root, "generated"))).toBe(true);
	});
});

describe("check on a failure", () => {
	const gates = [
		{ name: "first", command: "echo first-output; exit 3" },
		{ name: "second", command: "touch second-ran" },
	];

	it("stops at the first failing step and ends with FAIL: and its name", () => {
		const root = repo({ gates }, { "src/a.ts": "" });
		const result = check(root, ["--base=HEAD", "--skip=typecheck"]);

		expect(existsSync(join(root, "second-ran"))).toBe(false);
		expect(result.stdout).toContain("first-output\n✗ first ");
		expect(result.stdout).toContain(
			"  - stopped at the first failure, not run: second (--keep-going runs every step)\n",
		);
		expect(result.stdout).toEndWith("\nFAIL: first\n");
		expect(result.exitCode).toBe(1);
	});

	it("runs every step with --keep-going", () => {
		const root = repo({ gates }, { "src/a.ts": "" });
		const result = check(root, [
			"--base=HEAD",
			"--skip=typecheck",
			"--keep-going",
		]);

		expect(existsSync(join(root, "second-ran"))).toBe(true);
		expect(result.stdout).not.toContain("not run");
		expect(result.stdout).toEndWith("\nFAIL: first\n");
		expect(result.exitCode).toBe(1);
	});
});

// A commit paid for the same gates twice: `check`, then the pre-commit hook's
// `check --staged` seconds later on the tree that had just passed.
describe("check on a tree that already passed", () => {
	/** A gate that counts its runs in a file outside the repository. */
	function counted() {
		const counter = join(tempDir("buncargo-check-count-"), "runs");
		const gates = [{ name: "count", command: `echo ran >> ${counter}` }];
		const root = repo({ gates }, { "src/a.ts": "export const a = 1;\n" });
		const runs = () => readFileSync(counter, "utf8").trim().split("\n").length;
		const run = (...args: string[]) =>
			check(root, ["--skip=typecheck", ...args]);
		return { root, runs, run };
	}

	it("reuses the pass in the next check and in the hook's check --staged", () => {
		const { root, runs, run } = counted();

		expect(run("--base=HEAD").stdout).toMatch(/✓ count \d/);
		const again = run("--base=HEAD");
		git(root, "add", "-A");
		const hook = run("--staged");

		expect(runs()).toBe(1);
		for (const result of [again, hook]) {
			expect(result.stdout).toMatch(
				/✓ count reused \(passed \d+s ago in `buncargo check --skip=typecheck --base=HEAD`\)\n/,
			);
			expect(result.stdout).toEndWith("\nPASS\n");
			expect(result.exitCode).toBe(0);
		}
	});

	it("runs again once a file changed, and with --no-reuse", () => {
		const { root, runs, run } = counted();
		run("--base=HEAD");

		writeFileSync(join(root, "src/a.ts"), "export const a = 2;\n");
		run("--base=HEAD");
		expect(runs()).toBe(2);

		run("--base=HEAD", "--no-reuse");
		expect(runs()).toBe(3);
	});

	it("runs again in CI, which checks what it was given", () => {
		const { root, runs, run } = counted();
		run("--base=HEAD");

		const result = check(root, ["--skip=typecheck", "--base=HEAD"], {
			CI: "true",
		});

		expect(result.exitCode).toBe(0);
		expect(runs()).toBe(2);
	});
});

it("check says so and passes when nothing changed", () => {
	const root = repo({}, {});
	const result = check(root, ["--base=HEAD"]);
	expect(result.stdout).toBe("nothing changed\nPASS\n");
	expect(result.exitCode).toBe(0);
});

it("check docs reads a doc whose name git quotes", () => {
	const root = repo({}, { "docs/blåbær.md": "[x](gone.md)\n" });
	const result = check(root, ["docs"]);
	expect(result.stderr).toContain("docs/blåbær.md:1: broken link to gone.md");
	expect(result.exitCode).toBe(1);
});

it("check docs says how many files it read", () => {
	const root = repo(
		{},
		{ "readme.md": "# Hi\n", "docs/a.md": "[x](../readme.md)\n" },
	);
	const result = check(root, ["docs"]);
	expect(result.stdout).toBe("✓ docs: 2 files, 0 problems\n");
	expect(result.exitCode).toBe(0);
});
