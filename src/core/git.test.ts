import { expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { git, gitIgnoreBatch, gitIgnoredPaths } from "./git";
import { useTempDirs, withEnv } from "./test-env.testing";

const tempDir = useTempDirs();

it("lets Git scan the index once for a group of plain file names", () => {
	const root = tempDir("buncargo-ignore-");
	expect(git(root, ["init", "-q"]).ok).toBe(true);
	writeFileSync(join(root, ".gitignore"), "*.ts\n!keep.ts\n");
	writeFileSync(join(root, "tracked.ts"), "");
	expect(git(root, ["add", "-f", "tracked.ts"]).ok).toBe(true);

	const names = Array.from({ length: 80 }, (_, i) => `file ${i}.ts`);
	const paths = ["-leading.ts", ...names, "keep.ts", "tracked.ts"];
	const trace = join(root, "git-trace");
	const ignored = withEnv({ GIT_TRACE2_EVENT: trace }, () =>
		gitIgnoredPaths(root, paths),
	);

	expect(ignored).toEqual(new Set(["-leading.ts", ...names]));
	expect(gitIgnoreBatch(root, paths)).toEqual(ignored);
	expect(readFileSync(trace, "utf8")).toContain(
		'"check-ignore","--","-leading.ts"',
	);
});

it("uses NUL records for paths Git would quote or that exceed the argument budget", () => {
	const root = tempDir("buncargo-ignore-");
	expect(git(root, ["init", "-q"]).ok).toBe(true);
	writeFileSync(join(root, ".gitignore"), "*.ts\n");
	const names = Array.from({ length: 80 }, (_, i) => `file ${i}.ts`);
	const long = Array.from(
		{ length: 400 },
		(_, i) => `${"a".repeat(90)}${i}.ts`,
	);
	for (const paths of [[...names, "two\nlines.ts", "π.ts", 'a"b.ts'], long]) {
		const trace = join(root, `git-trace-${paths.length}`);
		const ignored = withEnv({ GIT_TRACE2_EVENT: trace }, () =>
			gitIgnoredPaths(root, paths),
		);
		expect(ignored).toEqual(new Set(paths));
		expect(readFileSync(trace, "utf8")).toContain(
			'"check-ignore","--stdin","-z"',
		);
	}
});

it("does not retry every file when there is no Git repository", () => {
	const root = tempDir("buncargo-ignore-");
	writeFileSync(join(root, ".gitignore"), "*.ts\n");
	const paths = Array.from({ length: 20 }, (_, i) => `file-${i}.ts`);
	for (const prefix of ["", "dir/../"]) {
		const trace = join(root, `git-trace-${prefix.length}`);
		const requested = paths.map((path) => prefix + path);
		const ignored = withEnv(
			{ GIT_CEILING_DIRECTORIES: dirname(root), GIT_TRACE2_EVENT: trace },
			() => gitIgnoredPaths(root, requested),
		);

		expect(ignored.size).toBe(0);
		const commands = readFileSync(trace, "utf8")
			.split("\n")
			.filter((line) => line.includes('"event":"start"'));
		expect(commands.length).toBeLessThanOrEqual(3);
		expect(gitIgnoreBatch(root, requested)).toBeUndefined();
	}
});
