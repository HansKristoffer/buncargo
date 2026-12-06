import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	pidRouteOwners,
	routesFromPlan,
	upsertHostRoutes,
} from "../../core/hosts/registry";
import {
	type EnvOverrides,
	NOT_CI,
	useTempDirs,
	withEnv,
} from "../../core/test-env.testing";
import { createDevEnvironment } from "../../environment";
import { runCli } from "../cli.testing";
import type { EnvJson } from "../json-documents";
import { formatEnvDotValue, formatEnvExports, getEnvDotPath } from "./env";

describe("getEnvDotPath", () => {
	const snapshot = {
		ports: { api: 3000, web: 3001 },
		urls: { api: "http://localhost:3000" },
		isWorktree: true,
	};

	it("reads nested values", () => {
		expect(getEnvDotPath(snapshot, "ports.api")).toBe(3000);
		expect(getEnvDotPath(snapshot, "urls.api")).toBe("http://localhost:3000");
		expect(getEnvDotPath(snapshot, "isWorktree")).toBe(true);
	});

	it("returns undefined for missing paths", () => {
		expect(getEnvDotPath(snapshot, "ports.missing")).toBeUndefined();
		expect(getEnvDotPath(snapshot, "ports.api.nested")).toBeUndefined();
	});
});

describe("formatEnvDotValue", () => {
	it("prints scalars raw and objects as JSON", () => {
		expect(formatEnvDotValue(3000)).toBe("3000");
		expect(formatEnvDotValue("http://localhost:3000")).toBe(
			"http://localhost:3000",
		);
		expect(formatEnvDotValue({ api: 3000 })).toBe('{"api":3000}');
	});
});

describe("formatEnvExports", () => {
	it("quotes values so a shell expands nothing", () => {
		expect(
			formatEnvExports({ DATABASE_URL: "postgres://a$b@x/db", NOTE: "it's" }),
		).toBe("export DATABASE_URL='postgres://a$b@x/db'\nexport NOTE='it'\\''s'");
	});
});

describe("buncargo env", () => {
	const tempDir = useTempDirs();
	/** A developer's machine with its own HOME, on the config's own ports. */
	const developer = (root: string): EnvOverrides => ({
		...NOT_CI,
		BUNCARGO_HOSTS: undefined,
		HOME: join(root, "home"),
		BUNCARGO_PORT_OFFSET: "0",
	});

	// During a daemon restart, or with one hostname unserved, `env`, `url`
	// and `open` printed localhost for every app while the run's apps held
	// their https URLs.
	it("prints the EnvJson document, naming each app whose route a live run serves, and only those", async () => {
		const root = tempDir("buncargo-env-");
		const config = {
			projectPrefix: "liveurls",
			services: {},
			apps: {
				api: { port: 3000, devCommand: false as const },
				web: { port: 3001, devCommand: false as const },
			},
			options: { hosts: true, worktreeIsolation: false },
		};
		writeFileSync(join(root, "package.json"), "{}");
		writeFileSync(
			join(root, "dev.config.ts"),
			`export default ${JSON.stringify(config)};`,
		);
		await withEnv(developer(root), async () => {
			// This test process stands in for the run serving web's route.
			const plan = createDevEnvironment(config, { root }).hosts?.plan ?? [];
			await upsertHostRoutes(
				routesFromPlan(
					plan.filter((entry) => entry.name === "web"),
					{ root, pid: process.pid },
				),
				{ owners: pidRouteOwners },
			);
		});

		const { exitCode, stdout, stderr } = runCli(root, ["env"], {
			env: developer(root),
		});
		expect({ exitCode, stderr }).toMatchObject({ exitCode: 0 });
		const document = JSON.parse(stdout) as EnvJson;
		// EnvJson is a contract scripts parse: a key may be added, never dropped.
		expect(Object.keys(document).sort()).toEqual([
			"captured",
			"details",
			"hosts",
			"isWorktree",
			"links",
			"localIp",
			"loopbackUrls",
			"overrides",
			"portOffset",
			"portOffsetProvenance",
			"ports",
			"projectName",
			"root",
			"urls",
			"vars",
		]);
		const { urls } = document;
		expect(urls.web).toMatch(
			/^https:\/\/(?:[a-z0-9-]+\.)?web\.liveurls\.localhost$/,
		);
		expect(urls.api).toBe("http://localhost:3000");
	});

	it("applies default and --profile env overrides", () => {
		const root = tempDir("buncargo-env-prof-");
		writeFileSync(join(root, "package.json"), "{}");
		writeFileSync(
			join(root, "dev.config.ts"),
			`export default {
				projectPrefix: "profenv",
				services: {},
				apps: { api: { port: 3000, devCommand: false } },
				env: () => ({
					FIREBASE_PROJECT_ID: "demo-prof",
					FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080",
				}),
				profiles: {
					default: { env: { ACTIVE_PROFILE: "local" } },
					dev: {
						env: (ports) => ({
							ACTIVE_PROFILE: "cloud-" + ports.api,
							FIREBASE_PROJECT_ID: "prof-dev",
							FIRESTORE_EMULATOR_HOST: undefined,
						}),
					},
				},
				options: { hosts: false, worktreeIsolation: false },
			};`,
		);
		const runEnv = (args: string[]) =>
			runCli(root, ["env", ...args], { env: developer(root) });

		const def = runEnv([]);
		expect(def.exitCode).toBe(0);
		const defJson = JSON.parse(def.stdout) as EnvJson;
		expect(defJson.vars.ACTIVE_PROFILE).toBe("local");
		expect(defJson.vars.FIREBASE_PROJECT_ID).toBe("demo-prof");
		expect(defJson.vars.FIRESTORE_EMULATOR_HOST).toBe("127.0.0.1:8080");

		const cloud = runEnv(["--profile=dev"]);
		expect(cloud.exitCode).toBe(0);
		const cloudJson = JSON.parse(cloud.stdout) as EnvJson;
		expect(cloudJson.vars.ACTIVE_PROFILE).toBe("cloud-3000");
		expect(cloudJson.vars.FIREBASE_PROJECT_ID).toBe("prof-dev");
		expect(cloudJson.vars.FIRESTORE_EMULATOR_HOST).toBeUndefined();
	});
});
