import { describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTempDirs, withEnv } from "../../../core/test-env.testing";
import { docPathsConfig, findDocProblems, formatDocProblem } from "./docs";

const tempDir = useTempDirs();

function docs(files: Record<string, string>) {
	const root = tempDir("buncargo-docs-");
	mkdirSync(join(root, "docs"));
	for (const [file, text] of Object.entries(files)) {
		writeFileSync(join(root, file), text);
	}

	return root;
}

function ignoreChecks(trace: string): number {
	return readFileSync(trace, "utf8")
		.split("\n")
		.filter((line) => line.includes('"name":"check-ignore"')).length;
}

describe("docs check", () => {
	it("reports links to missing files, relative to the linking doc", () => {
		const root = docs({
			"readme.md": [
				"[ok](docs/guide.md) [anchor](docs/guide.md#setup)",
				"[gone](docs/missing.md) [web](https://example.com) [top](#top)",
				"[template]({{url}}) [mail](mailto:a@b.c) [bad](%zz)",
			].join("\n"),
			"docs/guide.md": "[up](../readme.md) [space](my%20file.md)",
			"docs/my file.md": "",
		});
		expect(
			findDocProblems(root, ["readme.md", "docs/guide.md"], false).map(
				formatDocProblem,
			),
		).toEqual([
			"readme.md:2: broken link to docs/missing.md",
			"readme.md:3: broken link to %zz",
		]);
	});

	it("skips code fences and files that are gone, and flags a no-op bun command", () => {
		const root = docs({
			"a.md": [
				"```",
				"[inside](nowhere.md)",
				"```",
				"Run `bun --cwd apps/web run build`.",
			].join("\n"),
		});
		expect(
			findDocProblems(root, ["a.md", "deleted.md"], false).map(
				formatDocProblem,
			),
		).toEqual(["a.md:4: use `bun run --cwd <dir> <script>`"]);
	});

	it("checks backticked repository paths only when check.docs.paths is set", () => {
		const root = docs({
			"readme.md": [
				"`docs/guide.md` `docs/guide` `docs/guide.md:3` `docs/gone.ts`",
				"`docs/*.md` `docs/<name>.md` `docs/...` `src/not-a-root-dir.ts`",
				"`docs/example.ts` `docs/output/`",
			].join("\n"),
			"docs/guide.md": "`docs/guide.md` from the root, `guide.ts` alone",
			"docs/guide.ts": "",
			".gitignore": "docs/output/\n",
		});
		Bun.spawnSync(["git", "init", "-q"], { cwd: root });
		const exempt = [
			{ file: "readme.md", path: "docs/example.ts", reason: "worked example" },
		];

		expect(
			findDocProblems(root, ["readme.md"], { exempt }).map(formatDocProblem),
		).toEqual(["readme.md:1: `docs/gone.ts` does not exist"]);
		expect(findDocProblems(root, ["readme.md"], false)).toEqual([]);
		expect(
			findDocProblems(root, ["readme.md"], {
				exempt: [{ file: "**", reason: "another repository's paths" }],
			}),
		).toEqual([]);
	});

	it("asks git once across docs and reports each broken reference in order", () => {
		const root = docs({
			"readme.md": "`docs/out/` `docs/lost.ts` [bad](gone)\n`docs/out`",
			"docs/api.md": "`docs/test.ts` `docs/lost.ts:2` `docs/out/`",
			"docs/.gitignore": "out/\n*.ts\n!lost.ts\n",
		});
		Bun.spawnSync(["git", "init", "-q"], { cwd: root });
		const trace = join(root, "git-trace");

		const problems = withEnv({ GIT_TRACE2_EVENT: trace }, () =>
			findDocProblems(root, ["readme.md", "docs/api.md"], {}),
		);
		expect(problems.map(formatDocProblem)).toEqual([
			"readme.md:1: `docs/lost.ts` does not exist",
			"readme.md:1: broken link to gone",
			"readme.md:2: `docs/out` does not exist",
			"docs/api.md:1: `docs/lost.ts` does not exist",
		]);
		expect(ignoreChecks(trace)).toBe(1);
	});

	it("batches the remaining paths even when the first two cross symlinks", () => {
		const generated = Array.from(
			{ length: 30 },
			(_, i) => `\`docs/${i}.generated.ts\``,
		);
		const root = docs({
			"readme.md": [
				"`docs/link/file` `docs/alias/nested/file` `docs/out/`",
				generated.join(" "),
				"`docs/missing/../link/other` `docs/after.ts` `docs/end.generated.ts`",
			].join("\n"),
			".gitignore": "docs/out/\n*.generated.ts\n",
		});
		Bun.spawnSync(["git", "init", "-q"], { cwd: root });
		symlinkSync(".", join(root, "docs/link"));
		symlinkSync(".", join(root, "docs/alias"));
		const trace = join(root, "git-trace");

		const problems = withEnv({ GIT_TRACE2_EVENT: trace }, () =>
			findDocProblems(root, ["readme.md"], {}),
		);
		expect(problems.map(formatDocProblem)).toEqual([
			"readme.md:1: `docs/link/file` does not exist",
			"readme.md:1: `docs/alias/nested/file` does not exist",
			"readme.md:3: `docs/missing/../link/other` does not exist",
			"readme.md:3: `docs/after.ts` does not exist",
		]);
		expect(ignoreChecks(trace)).toBeLessThanOrEqual(5);
	});

	it("keeps checking unrelated paths together across a missing submodule and a link", () => {
		const root = docs({
			"readme.md": [
				"`docs/sub/ignored.ts` `docs/link/ignored.ts` `docs/subdir/ignored.ts`",
				Array.from({ length: 30 }, (_, i) => `\`docs/${i}.ts\``).join(" "),
				"`docs//sub/a.ts` `docs/./sub/b.ts` `docs/lost.ts`",
			].join("\n"),
			".gitignore": "*.ts\n!lost.ts\n",
		});
		Bun.spawnSync(["git", "init", "-q"], { cwd: root });
		const oid = Bun.spawnSync(["git", "hash-object", "readme.md"], {
			cwd: root,
		})
			.stdout.toString()
			.trim();
		expect(
			Bun.spawnSync(
				[
					"git",
					"update-index",
					"--add",
					"--cacheinfo",
					`160000,${oid},docs/sub`,
				],
				{ cwd: root },
			).success,
		).toBe(true);
		symlinkSync(".", join(root, "docs/link"));
		const trace = join(root, "git-trace");

		const problems = withEnv({ GIT_TRACE2_EVENT: trace }, () =>
			findDocProblems(root, ["readme.md"], {}),
		);
		expect(problems.map(formatDocProblem)).toEqual([
			"readme.md:1: `docs/sub/ignored.ts` does not exist",
			"readme.md:1: `docs/link/ignored.ts` does not exist",
			"readme.md:3: `docs//sub/a.ts` does not exist",
			"readme.md:3: `docs/./sub/b.ts` does not exist",
			"readme.md:3: `docs/lost.ts` does not exist",
		]);
		expect(ignoreChecks(trace)).toBeLessThanOrEqual(7);
	});

	it("keeps a leading dash in a path checked individually after a failed batch", () => {
		const root = docs({
			"readme.md":
				"`docs/link/a` `docs/out/` `docs/link/b` `-src/../-src/ok.ts`",
			".gitignore": "docs/out/\n*.ts\n",
		});
		Bun.spawnSync(["git", "init", "-q"], { cwd: root });
		mkdirSync(join(root, "-src"));
		symlinkSync(".", join(root, "docs/link"));

		expect(
			findDocProblems(root, ["readme.md"], {}).map(formatDocProblem),
		).toEqual([
			"readme.md:1: `docs/link/a` does not exist",
			"readme.md:1: `docs/link/b` does not exist",
		]);
	});

	it("reads the path check from check.docs", () => {
		expect(docPathsConfig(undefined)).toBe(false);
		expect(docPathsConfig(true)).toBe(false);
		expect(docPathsConfig({ paths: true })).toEqual({});
		expect(docPathsConfig({ paths: { exempt: [] } })).toEqual({ exempt: [] });
	});
});
