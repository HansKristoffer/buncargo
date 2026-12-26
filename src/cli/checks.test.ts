import { describe, expect, it } from "bun:test";
import type { AnyDevEnvironment, CheckContext } from "../types";
import { checkFailureError, isWarning, runChecks } from "./checks";

const ctx: CheckContext = {
	root: "/repo",
	env: {} as AnyDevEnvironment,
};

describe("runChecks", () => {
	it("reports every result, with a detail when a check gives one", async () => {
		const results = await runChecks(
			[
				// Handed the root and environment it was run with.
				{ name: "ok", check: (given) => given === ctx },
				{ name: "types", check: async () => false, fix: "bun run codegen" },
				{
					name: "bun",
					severity: "warning",
					check: () => ({ ok: false, detail: "running 1.2.0" }),
				},
			],
			ctx,
		);
		expect(
			results.map((result) => [result.check.name, result.ok, result.detail]),
		).toEqual([
			["ok", true, undefined],
			["types", false, undefined],
			["bun", false, "running 1.2.0"],
		]);
		expect(
			results.filter(isWarning).map((result) => result.check.name),
		).toEqual(["bun"]);
	});

	it("gives only a failure a severity", async () => {
		const results = await runChecks(
			[
				{ name: "bun", severity: "warning", check: () => true },
				{
					name: "login",
					check: () => ({ ok: false, severity: "warning" }),
				},
				{ name: "types", check: () => false },
			],
			ctx,
		);
		expect(results.map(isWarning)).toEqual([false, true, false]);
		expect(results[2]).toMatchObject({ ok: false, severity: "error" });
	});

	// A precondition that cannot even be evaluated is not met.
	it("counts a check that throws as failed", async () => {
		const [result] = await runChecks(
			[
				{
					name: "broken",
					check: () => {
						throw new Error("boom");
					},
				},
			],
			ctx,
		);
		expect(result).toMatchObject({ ok: false, detail: "boom" });
	});
});

describe("checkFailureError", () => {
	it("names every fix and points at setup", () => {
		const error = checkFailureError([
			{
				check: { name: "types", check: () => false, fix: "bun run codegen" },
				ok: false,
				severity: "error",
			},
			{
				check: { name: "env", check: () => false },
				ok: false,
				severity: "error",
			},
			{
				check: {
					name: "toml",
					check: () => false,
					fix: () => {},
					fixDescription: "patch shopify.app.toml",
				},
				ok: false,
				detail: "web_directories is empty",
				severity: "error",
			},
		]);
		expect(error.message).toBe("3 checks failed before starting:");
		expect(error.hints).toEqual([
			"types: run `bun run codegen`",
			"env",
			"toml (web_directories is empty): patch shopify.app.toml",
			"Or run `bunx buncargo setup` to run every fix.",
		]);
	});
});
