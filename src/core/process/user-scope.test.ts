import { expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeBinary, useTempDirs } from "../test-env.testing";
import { inOwnUserScope } from "./user-scope";

const tempDir = useTempDirs();

function userManager() {
	const dir = tempDir("buncargo-user-scope-");
	mkdirSync(join(dir, "run", "systemd"), { recursive: true });
	writeFileSync(join(dir, "run", "systemd", "private"), "");
	mkdirSync(join(dir, "bin"));
	const systemdRun = fakeBinary(join(dir, "bin"), "systemd-run", "");
	return {
		systemdRun,
		env: { XDG_RUNTIME_DIR: join(dir, "run"), PATH: join(dir, "bin") },
	};
}

it("runs in a scope of its own under a Linux user manager", () => {
	const { env, systemdRun } = userManager();
	expect(inOwnUserScope(["bun", "x"], "test", env, "linux")).toEqual([
		systemdRun,
		"--user",
		"--scope",
		"--collect",
		"--quiet",
		"--description=test",
		"--",
		"bun",
		"x",
	]);
});

it("leaves the command alone elsewhere, without a user manager, or when turned off", () => {
	const { env } = userManager();
	const argv = ["bun", "x"];
	expect(inOwnUserScope(argv, "test", env, "darwin")).toEqual(argv);
	expect(
		inOwnUserScope(
			argv,
			"test",
			{ ...env, XDG_RUNTIME_DIR: "/nonexistent" },
			"linux",
		),
	).toEqual(argv);
	expect(inOwnUserScope(argv, "test", { ...env, PATH: "" }, "linux")).toEqual(
		argv,
	);
	expect(
		inOwnUserScope(
			argv,
			"test",
			{ ...env, BUNCARGO_SYSTEMD_SCOPE: "0" },
			"linux",
		),
	).toEqual(argv);
});
