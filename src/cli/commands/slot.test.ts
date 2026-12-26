import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOT_CI, useTempDirs } from "../../core/test-env.testing";
import { runCli } from "../cli.testing";

const tempDir = useTempDirs();

/** The CLI in a scratch home, outside CI, so it takes a real slot. */
function runSlot(args: string[], env: Record<string, string> = {}) {
	const home = tempDir("buncargo-slot-home-");
	const result = runCli(tmpdir(), ["slot", ...args], {
		env: { ...NOT_CI, HOME: home, ...env },
	});
	return { ...result, home };
}

describe("buncargo slot", () => {
	it("runs the command with the shell's environment inside a slot, and passes its exit code on", () => {
		const result = runSlot(
			[
				"--",
				"sh",
				"-c",
				'echo "$OWN_VAR|$BUNCARGO_CHECK_SLOT|$BUNCARGO_CONNECT_TOKENS"; exit 3',
			],
			{ OWN_VAR: "kept", BUNCARGO_CONNECT_TOKENS: "secret" },
		);

		expect(result.exitCode).toBe(3);
		const [ownVar, slot, tokens] = result.stdout.trim().split("|");
		expect(ownVar).toBe("kept");
		// Like every project process, never the connect tokens.
		expect(tokens).toBe("");
		expect(slot).toBe(join(result.home, ".buncargo/check-slots/0.lock"));
		// Released once the command ended.
		expect(readFileSync(slot, "utf8")).toBe("");
	});

	it("exits 128 + N when a signal ends the command", () => {
		expect(runSlot(["--", "sh", "-c", "kill -TERM $$"]).exitCode).toBe(143);
	});
});
