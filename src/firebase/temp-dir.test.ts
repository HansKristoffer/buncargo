import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCheckoutTempDirs } from "../core/checkout-temp-dirs";
import { useTempHome } from "../core/test-env.testing";
import { createDevEnvironment } from "../environment";
import { emulatorTmpDir, firebase } from "./index";

useTempHome("all");

let checkout = "";

beforeEach(() => {
	checkout = mkdtempSync(join(tmpdir(), "buncargo-fb-tempdirs-"));
	writeFileSync(join(checkout, "package.json"), "{}");
	writeFileSync(
		join(checkout, "firebase.json"),
		JSON.stringify({
			emulators: { auth: { port: 9099 }, ui: { enabled: false } },
		}),
	);
});

afterEach(() => {
	rmSync(emulatorTmpDir(checkout), { recursive: true, force: true });
	rmSync(checkout, { recursive: true, force: true });
});

describe("firebase temp folder registration", () => {
	it("records the suite's temp dir as the checkout's for `buncargo gc`", async () => {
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

		// The start does not wait for the record: it lands just after.
		const deadline = performance.now() + 5000;
		while (
			readCheckoutTempDirs().length === 0 &&
			performance.now() < deadline
		) {
			await Bun.sleep(5);
		}
		expect(readCheckoutTempDirs()).toContainEqual({
			path: emulatorTmpDir(checkout),
			owner: "firebase",
			roots: [checkout],
			pidFiles: ["hub-*.json"],
		});
	});
});
