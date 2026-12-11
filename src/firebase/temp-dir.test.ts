import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
	removeTempDir,
	useTempDirs,
	useTempHome,
} from "../core/test-env.testing";
import { createDevEnvironment } from "../environment";
import type { IntegrationAppContext } from "../types";
import { emulatorTmpDir, firebase } from "./index";

useTempHome("all");

const tempDir = useTempDirs();
let checkout = "";

beforeEach(() => {
	// Under a hidden folder, so the suite is given the project through a link.
	checkout = join(tempDir("buncargo-fb-tempdirs-"), ".worktrees", "shop");
	mkdirSync(join(checkout, "functions"), { recursive: true });
	writeFileSync(join(checkout, "package.json"), "{}");
	writeFileSync(
		join(checkout, "firebase.json"),
		JSON.stringify({
			functions: { source: "functions" },
			emulators: { functions: { port: 5001 }, ui: { enabled: false } },
		}),
	);
});

afterEach(() => {
	removeTempDir(emulatorTmpDir(checkout));
	removeTempDir(join("/tmp", basename(emulatorTmpDir(checkout))));
});

function marker(dir: string): unknown {
	return JSON.parse(readFileSync(join(dir, ".buncargo-owner.json"), "utf8"));
}

describe("firebase temp folders", () => {
	it("writes nothing from appEnv, and links and marks its folders in beforeServers", async () => {
		const integration = firebase({ projectId: "demo-tempdirs" });
		const env = createDevEnvironment(
			{ projectPrefix: "fbtmp", services: {}, integrations: [integration] },
			{ root: checkout },
		);
		const context: IntegrationAppContext = {
			name: "firebase",
			config: env.apps.firebase as IntegrationAppContext["config"],
			root: checkout,
			workspaceId: "test",
		};
		const tmpDir = emulatorTmpDir(checkout);

		// What `buncargo env --app=firebase` and `secrets ls` ask for.
		const before = integration.appEnv?.(context) ?? {};
		const configPath = before.BUNCARGO_FIREBASE_CONFIG ?? "";
		const link = dirname(configPath);
		expect(configPath).toEndWith("firebase.buncargo.json");
		expect(existsSync(tmpDir)).toBe(false);
		expect(existsSync(link)).toBe(false);

		await integration.beforeApp?.("firebase", {
			root: checkout,
			selectedApps: ["firebase"],
			ports: env.ports,
		} as never);

		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		for (const dir of new Set([tmpDir, dirname(link)])) {
			expect(marker(dir)).toEqual({
				owner: "firebase",
				roots: [checkout],
				pidFiles: ["hub-*.json"],
			});
		}
		expect(integration.appEnv?.(context)?.BUNCARGO_FIREBASE_CONFIG).toBe(
			configPath,
		);
	});
});
