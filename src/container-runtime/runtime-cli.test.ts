import { describe, expect, it } from "bun:test";
import { runRuntimeCli, runRuntimeCliAsync } from "./runtime-cli";

/**
 * Real processes: whether a status was cut off or answered decides whether a
 * teardown may report nothing to stop.
 */
describe("the container runtime runner", () => {
	it("says a command it killed at the timeout timed out", async () => {
		const sync = runRuntimeCli("sleep", ["5"], { timeoutMs: 100 });
		const async = await runRuntimeCliAsync("sleep", ["5"], { timeoutMs: 100 });

		expect(sync).toMatchObject({ ok: false, status: "timedOut" });
		expect(async).toMatchObject({ ok: false, status: "timedOut" });
	});

	it("reads a command killed by a signal as cut off, not as an answer", () => {
		expect(runRuntimeCli("sh", ["-c", "kill -TERM $$"])).toMatchObject({
			ok: false,
			status: "timedOut",
		});
	});

	it("does not say a command that answered in time timed out", async () => {
		const sync = runRuntimeCli("sleep", ["not-a-duration"]);
		const async = await runRuntimeCliAsync("sleep", ["not-a-duration"]);

		expect(sync).toMatchObject({ ok: false, status: "exit" });
		expect(async).toMatchObject({ ok: false, status: "exit" });
	});
});
