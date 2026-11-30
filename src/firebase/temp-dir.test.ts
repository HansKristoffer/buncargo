import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { removeTempDir, useTempHome } from "../core/test-env.testing";
import { createDevEnvironment } from "../environment";
import { emulatorTmpDir, firebase } from "./index";

useTempHome("all");

let base = "";
let checkout = "";

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "buncargo-fb-tempdirs-"));
	// Under a hidden folder, so the suite is given the project through a link.
	checkout = join(base, ".worktrees", "shop");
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
	removeTempDir(base);
});

function marker(dir: string): unknown {
	return JSON.parse(readFileSync(join(dir, ".buncargo-owner.json"), "utf8"));
}

describe("firebase temp folders", () => {
	it("marks the suite's temp dir as the checkout's for `buncargo gc`", async () => {
		const integration = firebase({ projectId: "demo-tempdirs" });
		const env = createDevEnvironment(
			{ projectPrefix: "fbtmp", services: {}, integrations: [integration] },
			{ root: checkout },
		);

		await integration.hooks?.beforeServers?.({
			root: checkout,
			selectedApps: ["firebase"],
			ports: env.ports,
		} as never);

		expect(marker(emulatorTmpDir(checkout))).toEqual({
			owner: "firebase",
			roots: [checkout],
			pidFiles: ["hub-*.json"],
		});
	});
});
