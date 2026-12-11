import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { CI_ENV_VARS } from "./runtime-flags";

const COLORS = join(import.meta.dir, "colors.ts");

/**
 * This environment without anything that decides color: no CI variable
 * `isCI()` reads, so a CI runner tests the terminal check too.
 */
function plainEnv(
	env: Record<string, string>,
): Record<string, string | undefined> {
	const plain: Record<string, string | undefined> = { ...process.env };
	for (const name of [...CI_ENV_VARS, "NO_COLOR", "FORCE_COLOR"]) {
		delete plain[name];
	}
	return { ...plain, ...env };
}

/** What `expression` prints in a fresh process, which decides color once. */
function styledIn(env: Record<string, string>, expression: string): string {
	const script = `const { pc } = await import(${JSON.stringify(COLORS)}); process.stdout.write(${expression});`;
	const result = Bun.spawnSync([process.execPath, "-e", script], {
		env: plainEnv(env),
	});
	return result.stdout.toString();
}

/** `colorEnabled()` in a fresh process whose stdout is `stdout`. */
function enabledWith(
	stdout: "pipe" | "ignore",
	env: Record<string, string> = {},
): string {
	const script = `const { colorEnabled } = await import(${JSON.stringify(COLORS)}); process.stderr.write(String(colorEnabled()));`;
	const result = Bun.spawnSync([process.execPath, "-e", script], {
		env: plainEnv({ TERM: "xterm-256color", ...env }),
		stdout,
	});
	return result.stderr.toString();
}

describe("pc", () => {
	it("re-opens the outer style after a nested one closes, as picocolors does", () => {
		expect(
			styledIn({ FORCE_COLOR: "1" }, `pc.bold("a" + pc.dim("b") + "c")`),
		).toBe("\x1b[1ma\x1b[2mb\x1b[22m\x1b[1mc\x1b[22m");
		expect(styledIn({ FORCE_COLOR: "1" }, `pc.cyan(3000)`)).toBe(
			"\x1b[36m3000\x1b[39m",
		);
	});

	it("prints plain text when NO_COLOR is set, even when forced", () => {
		expect(
			styledIn({ FORCE_COLOR: "1", NO_COLOR: "1" }, `pc.bold(pc.red("x"))`),
		).toBe("x");
	});

	it("is off for a pipe and for /dev/null, which is a character device too", () => {
		expect(enabledWith("pipe")).toBe("false");
		expect(enabledWith("ignore")).toBe("false");
	});

	it("is on in CI without a terminal", () => {
		expect(enabledWith("pipe", { CI: "true" })).toBe("true");
	});
});
