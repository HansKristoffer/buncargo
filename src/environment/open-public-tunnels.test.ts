import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineDevConfig } from "../config/define-config";
import { useTempDirs } from "../core/test-env.testing";
import { createDevEnvironment } from "./create-dev-environment";

const tempDir = useTempDirs();

function environment(exposeApi: boolean) {
	const root = tempDir("buncargo-open-tunnel-");
	writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: [] }));
	writeFileSync(join(root, ".git"), "gitdir: /tmp/repo");
	return createDevEnvironment(
		defineDevConfig({
			projectPrefix: "otest",
			services: { postgres: { port: 5432 } },
			apps: {
				api: { port: 3000, devCommand: "bun run dev", expose: exposeApi },
				web: { port: 5173, devCommand: "bun run dev" },
			},
		}),
		{ root },
	);
}

type Dev = ReturnType<typeof environment>;

// The type errors are the guard for typed configs; these runtime guards
// cover configs loaded from disk.
describe("openPublicTunnels", () => {
	it.each([
		[
			"an unknown expose name",
			true,
			// @ts-expect-error - typed configs reject this name
			(dev: Dev) => dev.openPublicTunnels({ names: ["nope"] }),
			/Unknown expose target/,
		],
		[
			"a target that is not expose-enabled",
			true,
			// @ts-expect-error - web did not opt into expose, so it is not a name
			(dev: Dev) => dev.openPublicTunnels({ names: ["web"] }),
			/missing expose: true/,
		],
		[
			"an unknown waitForHealthy app name",
			true,
			// @ts-expect-error - "nope" is not a configured app key
			(dev: Dev) => dev.openPublicTunnels({ waitForHealthy: ["nope"] }),
			/Unknown app name/,
		],
		[
			"no configured expose targets",
			false,
			(dev: Dev) => dev.openPublicTunnels(),
			/No expose targets selected/,
		],
	] as const)("throws for %s", async (_case, exposeApi, open, error) => {
		await expect(open(environment(exposeApi))).rejects.toThrow(error);
	});
});
