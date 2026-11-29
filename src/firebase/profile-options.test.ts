import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useTempHome } from "../core/test-env.testing";
import { createDevEnvironment } from "../environment";
import type { DevConfig } from "../types";
import { firebase } from "./index";

useTempHome("all");
let root = "";

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "buncargo-firebase-profile-"));
	writeFileSync(join(root, "package.json"), "{}");
	writeFileSync(
		join(root, "firebase.json"),
		JSON.stringify({
			firestore: { rules: "firestore.rules" },
			functions: { source: "functions" },
			emulators: {
				auth: { port: 9099 },
				firestore: { port: 8080 },
				functions: { port: 5001 },
			},
		}),
	);
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("profiles.<name>.integrations: { firebase: { ... } }", () => {
	const config: DevConfig = {
		projectPrefix: "kanpla",
		services: {},
		apps: { web: { port: 3000, devCommand: "next dev" } },
		integrations: [
			firebase({
				projectId: "demo-kanpla",
				publicEnvPrefix: "NEXT_PUBLIC_",
				emulators: ["auth", "firestore"],
			}),
		],
		profiles: {
			functions: {
				integrations: {
					firebase: {
						emulators: ["auth", "firestore", "functions"],
						functionsEnv: { secrets: { path: "/functions" } },
					},
				},
			},
		},
	};

	it("changes the emulators and functionsEnv and keeps every other option", () => {
		const base = createDevEnvironment(config, { root });
		const profiled = createDevEnvironment(config, {
			root,
			profile: "functions",
		});

		expect(base.apps.firebase?.devCommand).toContain(
			"--project demo-kanpla --only auth,firestore ",
		);
		expect(profiled.apps.firebase?.devCommand).toContain(
			"--project demo-kanpla --only auth,functions,firestore ",
		);

		const [baseVars, profiledVars] = [base, profiled].map(
			(env) => env.buildEnvVars() as Record<string, string>,
		);
		// Not started without the profile: dialled where nothing answers.
		expect(baseVars.FIREBASE_FUNCTIONS_EMULATOR_HOST).toBe("127.0.0.1:9");
		expect(profiledVars.FIREBASE_FUNCTIONS_EMULATOR_HOST).not.toBe(
			"127.0.0.1:9",
		);
		expect(profiledVars).toMatchObject({
			FIREBASE_PROJECT_ID: "demo-kanpla",
			NEXT_PUBLIC_FIREBASE_PROJECT_ID: "demo-kanpla",
		});

		const scopes = (env: typeof base) =>
			env.integrations
				?.find((integration) => integration.name === "firebase")
				?.secretScopes?.({ selectedApps: ["firebase"], root });
		expect(scopes(base)).toEqual([]);
		expect(scopes(profiled)).toEqual([{ path: "/functions" }]);
	});

	it("loads a profile that drops the integrations beside one that gives them options", () => {
		const mixed: DevConfig = {
			...config,
			profiles: {
				...config.profiles,
				default: { apps: ["web", "firebase"] },
				lite: { integrations: false },
				build: {
					tasks: { functions: { command: "bun build", app: "firebase" } },
				},
			},
		};

		const lite = createDevEnvironment(mixed, { root, profile: "lite" });

		expect(Object.keys(lite.apps)).toEqual(["web"]);
		expect(
			createDevEnvironment(mixed, { root, profile: "functions" }).apps.firebase,
		).toBeDefined();
	});
});
