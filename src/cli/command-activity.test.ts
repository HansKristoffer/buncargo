import { expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lastCheckoutCommandAt } from "../core/run-activity";
import { useTempDirs } from "../core/test-env.testing";
import { runCli } from "./cli.testing";

const tempDir = useTempDirs();

it("counts a command run from a subdirectory against the checkout its run records", () => {
	// A detached run's idle limit reads this; the root is where `dev.config.ts`
	// resolves, not the working directory.
	const checkout = tempDir("buncargo-activity-");
	writeFileSync(join(checkout, "dev.config.ts"), "export default {};\n");
	mkdirSync(join(checkout, ".buncargo"));
	const nested = join(checkout, "apps", "web");
	mkdirSync(nested, { recursive: true });

	const before = Date.now();
	const result = runCli(nested, ["runs"]);
	expect(result.exitCode).toBe(0);
	expect(lastCheckoutCommandAt(checkout)).toBeGreaterThanOrEqual(
		before - 1_000,
	);
	expect(lastCheckoutCommandAt(nested)).toBeUndefined();
});
