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
