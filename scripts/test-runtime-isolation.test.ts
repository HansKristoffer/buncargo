import { expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { envWith, useTempDirs } from "../src/core/test-env.testing";

const tempDir = useTempDirs();

// A child that saw the developer's HOME or a reachable Docker would run the
// sweep against the real machine (AGENTS.md, "The ways to hurt yourself").
it.skipIf(process.platform === "win32")(
	"hands a spawned child the run's isolated environment",
	async () => {
		const script = 'printf "%s\\n%s" "$HOME" "$DOCKER_HOST"';
		const expected = `${process.env.HOME}\n${process.env.DOCKER_HOST}`;

		const sync = Bun.spawnSync(["sh", "-c", script]);
		expect(sync.stdout.toString()).toBe(expected);

		const child = Bun.spawn({ cmd: ["sh", "-c", script], stdout: "pipe" });
		expect(await new Response(child.stdout).text()).toBe(expected);
	},
);

// `bun run test` runs files in parallel workers, each file in a fresh global:
// the preload, and its isolation, has to reach every one of them.
it.skipIf(process.platform === "win32")(
	"keeps every parallel file isolated on every repetition",
	async () => {
		const dir = tempDir("buncargo-isolation-probe-");
		const probe = `import { beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
const home = process.env.HOME;
const ready = existsSync(home) && existsSync(process.env.BUNCARGO_TEMP_PARENTS);
beforeAll(() => {
    expect(ready).toBe(true);
    mkdirSync(join(home, ".buncargo"), { recursive: true });
});
test("probe", () => {
    expect(process.env.HOME).toBe(home);
	const child = Bun.spawnSync(["sh", "-c", 'command -v docker']);
	const binary = child.stdout.toString().trim();
	console.log("PROBE" + JSON.stringify({ home, docker: process.env.DOCKER_HOST, binary }));
});`;
		const files = ["a", "b"].map((name) => join(dir, `${name}.probe.ts`));
		for (const file of files) writeFileSync(file, probe);

		const run = Bun.spawn(
			[process.execPath, "test", "--parallel=2", "--rerun-each=2", ...files],
			{
				cwd: join(import.meta.dir, ".."),
				env: envWith({ HOME: dir, BUNCARGO_TEST_APPLE_CONTAINER: "0" }),
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [stdout, stderr] = await Promise.all([
			new Response(run.stdout).text(),
			new Response(run.stderr).text(),
		]);

		expect(await run.exited, stderr).toBe(0);

		const seen = `${stdout}${stderr}`
			.split("\n")
			.filter((line) => line.startsWith("PROBE"))
			.map(
				(line) =>
					JSON.parse(line.slice("PROBE".length)) as {
						home: string;
						docker: string;
						binary: string;
					},
			);

		expect(seen).toHaveLength(4);
		expect(new Set(seen.map((file) => file.home)).size).toBe(4);
		for (const file of seen) {
			expect(file.home).toStartWith(join(tmpdir(), "buncargo-test-home-"));
			expect(file.docker).toBe("unix:///nonexistent/buncargo-test.sock");
			expect(file.binary).toStartWith(
				join(tmpdir(), "buncargo-test-runtimes-"),
			);
		}
	},
);
