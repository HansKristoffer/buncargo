import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runSync } from "../core/process/exec";
import { envWith, useTempDirs } from "../core/test-env.testing";
import { CLI } from "./cli.testing";

const tempDir = useTempDirs();

describe("bin on Windows", () => {
	it("stops before any command runs and points at WSL", () => {
		const dir = tempDir("buncargo-bin-");
		const preload = join(dir, "win32.ts");
		writeFileSync(
			preload,
			'Object.defineProperty(process, "platform", { value: "win32" });',
		);
		const [bun, bin] = CLI as [string, string];
		const result = runSync([bun, "--preload", preload, bin, "status"], {
			cwd: dir,
			env: envWith({ NO_COLOR: "1" }),
		});

		expect(result.exitCode).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("run buncargo in WSL");
	});
});

describe("aliases and BUNCARGO_CLI_NAME", () => {
	it("routes `ps` to `ls` and respects BUNCARGO_CLI_NAME in hints", () => {
		const dir = tempDir("buncargo-bin-alias-");
		const [bun, bin] = CLI as [string, string];

		const psHelp = runSync([bun, bin, "ps", "--help"], {
			cwd: dir,
			env: envWith({ NO_COLOR: "1", BUNCARGO_CLI_NAME: "kanpla-buncargo" }),
		});
		expect(psHelp.exitCode).toBe(0);
		expect(psHelp.stdout).toContain("Usage: kanpla-buncargo ls");
		expect(psHelp.stderr).toContain(
			"`kanpla-buncargo ps` is `kanpla-buncargo ls`; use `kanpla-buncargo ls`.",
		);

		const unknown = runSync([bun, bin, "nope-cmd"], {
			cwd: dir,
			env: envWith({ NO_COLOR: "1", BUNCARGO_CLI_NAME: "kanpla-buncargo" }),
		});
		expect(unknown.exitCode).toBe(1);
		expect(unknown.stderr).toContain(
			'Run "kanpla-buncargo help" for available commands.',
		);
	});
});
