import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimOffset, withOffsetClaimsLock } from "../core/offset-claims";
import {
	allocatePortBlock,
	type PortedApp,
	type PortPlan,
} from "../core/port-allocation";
import { useTempHome } from "../core/test-env.testing";
import { createDevEnvironment } from "../environment";
import type { DevConfig } from "../types";
import {
	FUNCTIONS_INSPECTOR_BASE_PORT,
	inspectorAddress,
	inspectorBasePort,
	nodeCodebaseCount,
} from "./emulators";
import { emulatorTmpDir, firebase } from "./index";

const FUNCTIONS_INSPECTOR_LABEL = "Functions inspector";

// `firebase({ inspectFunctions })`: firebase-tools' `--inspect-functions`
// debug mode (one shared worker, an inspector) on a port of the checkout's
// own block.

useTempHome("all");
const savedOffset = process.env.BUNCARGO_PORT_OFFSET;
const roots: string[] = [];

/** A checkout with a `firebase.json` that emulates functions. */
function checkout(firebaseJson: object = FIREBASE_JSON): string {
	const root = mkdtempSync(join(tmpdir(), "buncargo-fb-inspect-"));
	roots.push(root);
	writeFileSync(join(root, "package.json"), "{}");
	writeFileSync(join(root, "firebase.json"), JSON.stringify(firebaseJson));
	return root;
}

const FIREBASE_JSON = {
	firestore: { rules: "firestore.rules" },
	functions: { source: "functions" },
	emulators: {
		auth: { port: 9099 },
		firestore: { port: 8080 },
		functions: { port: 5001 },
	},
};

const config = (
	options: Parameters<typeof firebase>[0],
	profileOptions?: Parameters<typeof firebase>[0],
): DevConfig => ({
	projectPrefix: "kanpla",
	services: {},
	apps: { web: { port: 3000, devCommand: "next dev" } },
	integrations: [firebase({ projectId: "demo-kanpla", ...options })],
	...(profileOptions
		? {
				profiles: {
					functions: { integrations: { firebase: profileOptions } },
				},
			}
		: {}),
});

let root = "";

beforeAll(() => {
	root = checkout();
	process.env.BUNCARGO_PORT_OFFSET = "100";
});

afterEach(() => {
	process.env.BUNCARGO_PORT_OFFSET = "100";
});

afterAll(() => {
	if (savedOffset === undefined) delete process.env.BUNCARGO_PORT_OFFSET;
	else process.env.BUNCARGO_PORT_OFFSET = savedOffset;
	for (const dir of roots) {
		rmSync(emulatorTmpDir(dir), { recursive: true, force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("helpers", () => {
	it("takes 9229 or the given number as the base port", () => {
		expect(inspectorBasePort(undefined)).toBeUndefined();
		expect(inspectorBasePort(false)).toBeUndefined();
		expect(inspectorBasePort(true)).toBe(FUNCTIONS_INSPECTOR_BASE_PORT);
		expect(inspectorBasePort(27150)).toBe(27150);
	});

	// firebase-tools passes `--inspect=${connectableHostname(host)}:${port}`.
	it("names the host the inspector binds: the Functions emulator's, made connectable", () => {
		expect(inspectorAddress({}, 9329)).toBe("127.0.0.1:9329");
		const at = (host: string) =>
			inspectorAddress({ emulators: { functions: { host } } }, 9329);
		expect(at("0.0.0.0")).toBe("127.0.0.1:9329");
		expect(at("::")).toBe("[::1]:9329");
		expect(at("::1")).toBe("[::1]:9329");
		expect(at("localhost")).toBe("localhost:9329");
	});

	it("counts the Node.js codebases firebase.json lists", () => {
		expect(nodeCodebaseCount({})).toBe(1);
		expect(nodeCodebaseCount({ functions: { source: "functions" } })).toBe(1);
		expect(
			nodeCodebaseCount({
				functions: [
					{ source: "a", codebase: "a" },
					{ source: "b", codebase: "b", runtime: "nodejs22" },
					{ source: "py", codebase: "py", runtime: "python312" },
				],
			}),
		).toBe(2);
	});
});

describe("firebase({ inspectFunctions })", () => {
	it("starts the Functions emulator in debug mode on the checkout's inspector port", () => {
		const env = createDevEnvironment(config({ inspectFunctions: true }), {
			root,
		});
		const app = env.apps.firebase;
		const command = String(app?.devCommand);

		expect(command).toContain(
			'--only auth,functions,firestore --inspect-functions="$FIREBASE_FUNCTIONS_INSPECTOR_PORT"',
		);
		// Claimed and probed with the block, moved by the offset with the rest.
		expect(app?.extraPorts).toContain(FUNCTIONS_INSPECTOR_BASE_PORT);
		const appEnv = env.buildAppEnvVars("firebase");
		expect(appEnv.FIREBASE_FUNCTIONS_INSPECTOR_PORT).toBe("9329");
		// The firebase app's only: the other apps never see it.
		expect(env.buildAppEnvVars("web")).not.toHaveProperty(
			"FIREBASE_FUNCTIONS_INSPECTOR_PORT",
		);

		// What the app's shell hands firebase-tools.
		const flag = /--inspect-functions="\$\w+"/.exec(command)?.[0];
		const shell = Bun.spawnSync(["/bin/sh", "-c", `printf %s ${flag}`], {
			env: { PATH: process.env.PATH ?? "", ...appEnv },
		});
		expect(shell.stdout.toString()).toBe("--inspect-functions=9329");

		expect(env.details()[FUNCTIONS_INSPECTOR_LABEL]).toBe("127.0.0.1:9329");
	});

	it("takes a base port of the config's choosing, still moved by the offset", () => {
		const env = createDevEnvironment(config({ inspectFunctions: 27150 }), {
			root,
		});
		expect(env.apps.firebase?.extraPorts).toContain(27150);
		expect(
			env.buildAppEnvVars("firebase").FIREBASE_FUNCTIONS_INSPECTOR_PORT,
		).toBe("27250");
		expect(env.details()[FUNCTIONS_INSPECTOR_LABEL]).toBe("127.0.0.1:27250");
	});

	it("changes nothing when off, or when the run starts no Functions emulator", () => {
		for (const options of [
			{},
			{ inspectFunctions: true, emulators: ["auth", "firestore"] as const },
		]) {
			const env = createDevEnvironment(
				config({
					...options,
					emulators: options.emulators && [...options.emulators],
				}),
				{ root },
			);
			expect(String(env.apps.firebase?.devCommand)).not.toContain(
				"--inspect-functions",
			);
			expect(env.apps.firebase?.extraPorts).not.toContain(
				FUNCTIONS_INSPECTOR_BASE_PORT,
			);
			expect(env.buildAppEnvVars("firebase")).not.toHaveProperty(
				"FIREBASE_FUNCTIONS_INSPECTOR_PORT",
			);
			expect(env.details()).not.toHaveProperty(FUNCTIONS_INSPECTOR_LABEL);
		}
	});

	it("is set per profile through the integration override", () => {
		const profiled = config(
			{ emulators: ["auth", "firestore"] },
			{ emulators: ["auth", "firestore", "functions"], inspectFunctions: true },
		);
		const base = createDevEnvironment(profiled, { root });
		const functions = createDevEnvironment(profiled, {
			root,
			profile: "functions",
		});

		expect(String(base.apps.firebase?.devCommand)).not.toContain(
			"--inspect-functions",
		);
		expect(String(functions.apps.firebase?.devCommand)).toContain(
			'--inspect-functions="$FIREBASE_FUNCTIONS_INSPECTOR_PORT"',
		);
		expect(functions.apps.firebase?.extraPorts).toContain(
			FUNCTIONS_INSPECTOR_BASE_PORT,
		);
		expect(functions.details()[FUNCTIONS_INSPECTOR_LABEL]).toBe(
			"127.0.0.1:9329",
		);
	});

	it("refuses a port firebase-tools refuses, and several Node.js codebases", () => {
		expect(() =>
			createDevEnvironment(config({ inspectFunctions: 80 }), { root }),
		).toThrow("must be true or a base port from 1024 to 56535");

		const twoCodebases = checkout({
			...FIREBASE_JSON,
			functions: [
				{ source: "a", codebase: "a" },
				{ source: "b", codebase: "b" },
			],
		});
		expect(() =>
			createDevEnvironment(config({ inspectFunctions: true }), {
				root: twoCodebases,
			}),
		).toThrow("needs a single Node.js functions codebase");
	});

	// A `firebase` app of the config's own never gets the flag: an inspector
	// row there would name a port nothing listens on.
	it("refuses a config that defines the firebase app itself", () => {
		const own = config({ inspectFunctions: true });
		own.apps = {
			...own.apps,
			firebase: { port: 4000, devCommand: "firebase emulators:start" },
		};
		expect(() => createDevEnvironment(own, { root })).toThrow(
			"this config defines apps.firebase itself",
		);
	});
});

describe("the inspector port in the checkout's block", () => {
	/** The `firebase` app as the allocator sees it, ports as configured. */
	const firebaseApp = (): Record<string, PortedApp> => {
		const env = createDevEnvironment(config({ inspectFunctions: true }), {
			root,
		});
		const app = env.apps.firebase;
		if (!app) throw new Error("firebase app");
		return { firebase: app };
	};

	const allocate = (
		at: string,
		worktreeName: string,
		claim = true,
	): PortPlan => {
		delete process.env.BUNCARGO_PORT_OFFSET;
		return allocatePortBlock({
			claim,
			projectPrefix: "kanpla",
			projectName: `kanpla-${worktreeName}`,
			worktreeName,
			root: at,
			services: {},
			apps: firebaseApp(),
			getOwner: () => null,
		});
	};
	const inspectorOf = (plan: PortPlan) =>
		FUNCTIONS_INSPECTOR_BASE_PORT + plan.offset;

	it("differs between two checkouts, and neither is 9229", () => {
		const first = allocate(checkout(), "first");
		const second = allocate(checkout(), "second");

		expect(first.offset).not.toBe(second.offset);
		expect(inspectorOf(first)).not.toBe(inspectorOf(second));
		expect([inspectorOf(first), inspectorOf(second)]).not.toContain(9229);
	});

	it("moves a checkout off a block whose inspector port another checkout claims", () => {
		const at = checkout();
		const hashed = allocate(at, "third", false).offset;
		const other = checkout();
		withOffsetClaimsLock(() =>
			claimOffset({
				root: other,
				offset: hashed + 7,
				ports: [FUNCTIONS_INSPECTOR_BASE_PORT + hashed],
				projectName: "other",
			}),
		);

		expect(allocate(at, "third").offset).not.toBe(hashed);
	});
});
