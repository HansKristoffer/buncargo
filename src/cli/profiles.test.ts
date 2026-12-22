import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTempDirs } from "../core/test-env.testing";
import { requireConfigLocation } from "../loader";
import { CliError } from "./errors";
import { loadStartPlan } from "./profile-compat";
import { selectProfileApps } from "./run-cli";

const tempDir = useTempDirs();

const env = {
	profiles: {
		default: { apps: ["shopify"] },
		full: { apps: ["shopify", "forecast"] },
	},
};

describe("selectProfileApps", () => {
	it("uses the default profile when none is named", () => {
		expect(selectProfileApps(env, undefined)).toEqual(["shopify"]);
	});

	it("uses the named profile", () => {
		expect(selectProfileApps(env, "full")).toEqual(["shopify", "forecast"]);
	});

	// Without a default profile a bare `dev` runs every app.
	it("selects everything without profiles or when a profile omits apps", () => {
		expect(selectProfileApps({}, undefined)).toBeUndefined();
		expect(
			selectProfileApps({ profiles: { full: { apps: ["a"] } } }, undefined),
		).toBeUndefined();
		expect(
			selectProfileApps(
				{ profiles: { cloud: { env: { MODE: "cloud" } } } },
				"cloud",
			),
		).toBeUndefined();
	});

	it("names the available profiles for an unknown one", () => {
		try {
			selectProfileApps(env, "nope");
			throw new Error("expected a CliError");
		} catch (error) {
			expect(error).toBeInstanceOf(CliError);
			expect((error as CliError).hints).toEqual([
				"Available profiles: default, full",
			]);
		}
	});
});

// It read `apps: "all"` as the app names "a", "l" and "l", so `start` and
// `dev --detach` refused the profile that attached `dev` runs.
it("plans every app of a profile with apps: all for start and dev --detach", async () => {
	const root = tempDir("buncargo-profile-all-");
	const config = {
		projectPrefix: "demo",
		services: {},
		apps: {
			api: { port: 3000, devCommand: "bun api.ts" },
			web: { port: 3001, devCommand: "bun web.ts" },
		},
		profiles: { default: { apps: ["api"] }, full: { apps: "all" } },
	};
	writeFileSync(
		join(root, "dev.config.ts"),
		`export default ${JSON.stringify(config)};`,
	);
	const location = requireConfigLocation(root, { walkUp: false });

	const bare = await loadStartPlan(location, {});
	expect(bare.targetApps).toEqual(["api"]);
	const full = await loadStartPlan(location, { profile: "full" });
	expect(full.targetApps).toEqual(["api", "web"]);
	await expect(loadStartPlan(location, { apps: ["wbe"] })).rejects.toThrow(
		"Unknown app name(s) in onlyApps: wbe",
	);
});
