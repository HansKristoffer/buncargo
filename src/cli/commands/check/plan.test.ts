import { describe, expect, it, spyOn } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { useTempDirs } from "../../../core/test-env.testing";
import {
	type CheckFiles,
	type CheckRepo,
	filterPlan,
	formatCommands,
	planCheck,
	selectGates,
	testsFor,
	touches,
} from "./plan";

const tempDir = useTempDirs();

function tree(files: string[]) {
	const root = tempDir("buncargo-check-");
	for (const file of files) {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), "");
	}
	return root;
}

const gates = [
	{ name: "i18n", command: "x", when: ["**/locales/**"] },
	{ name: "web", command: "x", when: ["apps/web/**", "packages/**"] },
	{ name: "codegen", command: "x", staged: false },
];

describe("check gates", () => {
	it("selects a gate when a changed file matches its globs", () => {
		expect(
			selectGates(gates, ["apps/web/src/a.ts"], "changed").map((g) => g.name),
		).toEqual(["web", "codegen"]);
		expect(
			selectGates(gates, ["apps/api/locales/en.json"], "changed").map(
				(g) => g.name,
			),
		).toEqual(["i18n", "codegen"]);
	});

	it("treats a root manifest or the dev config as touching every gate", () => {
		for (const file of ["package.json", "bun.lock", "dev.config.ts"]) {
			expect(selectGates(gates, [file], "changed")).toHaveLength(3);
		}
	});

	it("lets a gate with when ignore root-wide files", () => {
		const scoped = [
			{ name: "web", command: "x", when: ["apps/web/**"], rootWide: false },
		];
		expect(selectGates(scoped, ["package.json"], "changed")).toEqual([]);
		expect(selectGates(scoped, ["apps/web/a.ts"], "changed")).toHaveLength(1);
	});

	it("leaves non-staged gates out of --staged and runs everything in --all", () => {
		expect(
			selectGates(gates, ["package.json"], "staged").map((g) => g.name),
		).toEqual(["i18n", "web"]);
		expect(selectGates(gates, [], "all")).toHaveLength(3);
	});

	it("matches Markdown at any depth", () => {
		expect(touches(["readme.md"], ["**/*.md", "*.md"], "changed")).toBe(true);
		expect(touches(["docs/a/b.md"], ["**/*.md"], "changed")).toBe(true);
		expect(touches(["src/a.ts"], ["**/*.md"], "changed")).toBe(false);
	});
});

describe("tests next to changed files", () => {
	it("uses one test glob per ordinary directory and matches complete stems", async () => {
		const root = tree([
			"src/a.test.ts",
			"src/a.extra.test.js",
			"src/a.deep.extra.test.tsx",
			"src/ab.test.ts",
			"src/a.test.mts",
			"src/user.name.db.test.jsx",
			"src/user.test.ts",
			"src/nested/a.test.ts",
			"src/nested/b.test.ts",
			"src/nested/c.test.ts",
		]);
		const changed = [
			"src/a.ts",
			"src/a.extra.tsx",
			"src/a.mjs",
			"src/user.name.cts",
			"src/nested/b.ts",
			"src/nested/c.js",
			"src/nested/c.test.ts",
		];

		const scans = spyOn(Bun.Glob.prototype, "scan");
		const direct = spyOn(Bun.Glob.prototype, "scanSync");
		try {
			expect(await testsFor(root, changed, {})).toEqual([
				"src/a.deep.extra.test.tsx",
				"src/a.extra.test.js",
				"src/a.test.ts",
				"src/nested/b.test.ts",
				"src/nested/c.test.ts",
				"src/user.name.db.test.jsx",
			]);
			// A glob starting at the root also lists every ancestor on the way.
			const calls = [...scans.mock.calls, ...direct.mock.calls];
			expect(calls.map(([cwd]) => cwd)).toEqual([
				join(root, "src"),
				join(root, "src/nested"),
			]);
		} finally {
			direct.mockRestore();
			scans.mockRestore();
		}
	});

	it.skipIf(process.platform === "win32")(
		"keeps literal directory symlinks and ignores missing folders",
		async () => {
			const root = tree(["src/a.test.ts", "lib/b.test.ts"]);
			symlinkSync("src", join(root, "alias"), "dir");
			const changed = ["alias/a.ts", "lib/b.ts", "missing/a.ts"];

			expect(await testsFor(root, changed, {})).toEqual([
				"alias/a.test.ts",
				"lib/b.test.ts",
			]);
		},
	);

	it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
		"preserves a scan failure at an unreadable ancestor",
		async () => {
			const root = tree(["src/a.test.ts", "limited/lib/b.test.ts"]);
			// The child can be opened by name, but listing its parent fails.
			chmodSync(join(root, "limited"), 0o100);

			await expect(
				testsFor(root, ["src/a.ts", "limited/lib/b.ts"], {}),
			).rejects.toThrow("limited");
		},
	);

	it("keeps the existing glob semantics alongside ordinary source names", async () => {
		const root = tree([
			"routes/i.test.ts",
			"routes/data.test.ts",
			"routes/data.db.test.js",
			"routes/other.test.ts",
			"routes/[id].test.ts",
			".hidden/page.test.tsx",
		]);
		const changed = ["routes/[id].ts", "routes/data.js", ".hidden/page.ts"];

		expect(await testsFor(root, changed, {})).toEqual([
			".hidden/page.test.tsx",
			"routes/data.db.test.js",
			"routes/data.test.ts",
			"routes/i.test.ts",
		]);
	});

	it("finds a changed test and the tests beside a changed source", async () => {
		const root = tree([
			"src/a.ts",
			"src/a.test.ts",
			"src/a.database.test.ts",
			"src/ab.test.ts",
			"src/b.test.tsx",
			"e2e/flow.test.ts",
		]);
		expect(
			await testsFor(root, ["src/a.ts", "src/b.test.tsx", "readme.md"], {}),
		).toEqual(["src/a.database.test.ts", "src/a.test.ts", "src/b.test.tsx"]);
	});

	it("drops deleted and excluded tests", async () => {
		const root = tree(["e2e/flow.test.ts", "e2e/flow.ts"]);
		expect(
			await testsFor(root, ["gone.test.ts", "e2e/flow.ts"], {
				exclude: ["e2e/**"],
			}),
		).toEqual([]);
	});

	it("adds the testAlso tests a changed file selects", async () => {
		const root = tree([
			"src/api/routes.ts",
			"test/api.integration.test.ts",
			"test/web.integration.test.ts",
		]);
		const also = [
			{ when: ["src/api/**"], tests: ["test/api.*.test.ts"] },
			{ when: ["src/web/**"], tests: ["test/web.*.test.ts"] },
		];
		expect(await testsFor(root, ["src/api/routes.ts"], { also })).toEqual([
			"test/api.integration.test.ts",
		]);
	});
});

describe("bun fmt", () => {
	const base = [
		"bun",
		"fmt",
		"--no-script",
		"--ignore-unknown",
		"--no-error-on-unmatched-pattern",
	];
	const checkOnly = [...base.slice(0, 3), "--check", ...base.slice(3)];
	const files = ["src/a.ts", "src/b.vue", "readme.md"];
	const globs = ["**/*.{ts,tsx,vue}"];

	it("checks by default and writes only when write is true", () => {
		expect(formatCommands(true, files, "changed", false)).toEqual([
			{ label: "bun fmt --check (3 files)", command: [...checkOnly, ...files] },
		]);
		expect(formatCommands(true, files, "changed", true)).toEqual([
			{ label: "bun fmt (3 files)", command: [...base, ...files] },
		]);
		expect(formatCommands(globs, files, "staged", false)).toEqual([
			{
				label: "bun fmt --check (2 files)",
				command: [...checkOnly, "src/a.ts", "src/b.vue"],
			},
		]);
	});

	it("checks the whole repo, within the globs, with --all", () => {
		expect(formatCommands(true, [], "all", false)).toEqual([
			{ label: "bun fmt --check", command: checkOnly },
		]);
		expect(formatCommands(globs, [], "all", false)).toEqual([
			{ label: "bun fmt --check", command: [...checkOnly, ...globs] },
		]);
		expect(formatCommands(globs, [], "all", true)).toEqual([
			{ label: "bun fmt", command: [...base, ...globs] },
		]);
	});

	it("runs nothing when no file matches, and chunks a long list", () => {
		expect(formatCommands(globs, ["readme.md"], "changed", false)).toEqual([]);
		const many = Array.from({ length: 450 }, (_, i) => `src/${i}.ts`);
		expect(
			formatCommands(true, many, "changed", false).map((step) => step.label),
		).toEqual([
			"bun fmt --check (200 files)",
			"bun fmt --check (200 files)",
			"bun fmt --check (50 files)",
		]);
	});
});

describe("planCheck", () => {
	const repo: CheckRepo = {
		biome: true,
		pinnedBun: "1.4.4",
		buncargo: ["buncargo"],
	};
	const run = { keepGoing: false, reuse: true, write: false };
	const files: CheckFiles = {
		changed: ["src/a.ts", "readme.md", "gone.ts"],
		existing: ["src/a.ts", "readme.md"],
		tests: ["src/a.test.ts", "src/a.database.test.ts"],
	};
	const config = {
		format: true,
		gates: [
			{ name: "codegen", command: "bun run gen --check", fix: "bun run gen" },
		],
		testDeferred: { files: ["**/*.database.test.ts"] },
	} as const;

	it("orders the steps read-only by default and leaves the deferred tests out of the test run", () => {
		const plan = planCheck(config, files, "changed", repo, run);
		expect(plan.steps.map((step) => [step.name, step.label])).toEqual([
			["bun-version", "bun 1.4.4 (.bun-version)"],
			["format", "bun fmt --check (2 files)"],
			["biome", "biome (2 files)"],
			["docs", "docs"],
			["typecheck", "typecheck"],
			["codegen", "codegen"],
			["tests", "tests (1 files)"],
		]);
		expect(plan.deferred).toEqual({
			files: ["src/a.database.test.ts"],
			command: "bun test ./src/a.database.test.ts",
			strict: false,
		});
	});

	it("writes formatter, Biome and gate fixes only when write is true", () => {
		const gateFix = (mode: "changed" | "staged" | "all", write: boolean) => {
			const gate = planCheck(config, files, mode, repo, {
				...run,
				write,
			}).steps.find((step) => step.name === "codegen");
			return gate?.kind === "command" ? gate.fix : "missing";
		};
		expect(gateFix("changed", false)).toBeUndefined();
		expect(gateFix("staged", false)).toBeUndefined();
		expect(gateFix("all", false)).toBeUndefined();
		expect(gateFix("changed", true)).toEqual(["sh", "-c", "bun run gen"]);
		expect(gateFix("all", true)).toEqual(["sh", "-c", "bun run gen"]);

		const writing = planCheck(config, files, "changed", repo, {
			...run,
			write: true,
		});
		expect(writing.steps.map((step) => [step.name, step.label])).toEqual([
			["bun-version", "bun 1.4.4 (.bun-version)"],
			["format", "bun fmt (2 files)"],
			["biome", "biome --write (2 files)"],
			["docs", "docs"],
			["typecheck", "typecheck"],
			["codegen", "codegen"],
			["tests", "tests (1 files)"],
		]);
	});

	it("drops the deferred tests with the tests step", () => {
		const plan = planCheck(config, files, "changed", repo, run);
		expect(filterPlan(plan, { skip: ["tests"] }).deferred).toBeUndefined();
		expect(filterPlan(plan, { only: ["tests"] }).deferred).toEqual(
			plan.deferred,
		);
	});

	it("has the typecheck stop at its first failure and reuse passes as the run does", () => {
		const typecheck = (mode: "changed" | "staged", options = run) => {
			const step = planCheck(config, files, mode, repo, options).steps.find(
				(candidate) => candidate.name === "typecheck",
			);
			return step?.kind === "command" ? step.command : [];
		};
		expect(typecheck("changed")).toEqual([
			"buncargo",
			"typecheck",
			"--changed",
			"--bail",
		]);
		expect(typecheck("staged")).toEqual([
			"buncargo",
			"typecheck",
			"--changed=HEAD",
			"--bail",
		]);
		expect(
			typecheck("changed", { keepGoing: true, reuse: false, write: false }),
		).toEqual(["buncargo", "typecheck", "--changed", "--no-reuse"]);
	});

	it("marks a gate that opts out of reuse, and the typecheck, as always run", () => {
		const gates = [
			{ name: "codegen", command: "bun run gen --check" },
			{ name: "schema drift", command: "bun run db:diff", reuse: false },
		];
		const plan = planCheck({ gates }, files, "staged", repo, run);
		const reuse = (name: string) => {
			const step = plan.steps.find((candidate) => candidate.name === name);
			return step?.kind === "command" ? step.reuse : "missing";
		};
		expect(reuse("codegen")).toBeUndefined();
		expect(reuse("schema drift")).toBe(false);
		expect(reuse("typecheck")).toBe(false);
	});

	it("plans nothing for an empty change", () => {
		const empty = { changed: [], existing: [], tests: [] };
		expect(planCheck(config, empty, "staged", repo, run).steps).toEqual([]);
	});
});
