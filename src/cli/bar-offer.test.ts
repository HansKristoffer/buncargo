import { describe, expect, it, spyOn } from "bun:test";
import { readBarCheckCache, writeBarCheckCache } from "../core/bar-update";
import type { BarRelease } from "../core/menubar";
import { REGISTRY_VERSION } from "../core/run-registry";
import { useTempHome } from "../core/test-env.testing";
import { updateBar } from "./bar-offer";

useTempHome();

const release = { version: "9.0.0", zipUrl: "https://zip" };

/** `updateBar` over a stand-in GitHub and installer, and what it asked of them. */
async function update(
	registryVersion: number,
	outcome: "installs" | "refuses" | "offline",
) {
	const fetches: unknown[] = [];
	const installs: (BarRelease | undefined)[] = [];
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	const installed = { path: "/bar.app", version: "1.0.0", registryVersion };
	const run = updateBar(installed, new AbortController().signal, {
		fetchLatestBarRelease: async () => {
			fetches.push(release);
			if (outcome === "offline") throw new Error("offline");
			return release;
		},
		installBar: async (_signal, asked) => {
			installs.push(asked);
			if (outcome === "refuses") throw new Error("reads runs.json v0");
			return { path: "/bar.app", version: release.version };
		},
	});
	const failed = await run.then(
		() => false,
		() => true,
	);
	const warnings = warn.mock.calls.length;
	warn.mockRestore();
	return { failed, fetches: fetches.length, installs, warnings };
}

describe("updateBar", () => {
	const old = REGISTRY_VERSION - 1;

	it("installs the release it fetched when the app cannot read runs.json, whatever the cache says", async () => {
		writeBarCheckCache({ checkedAt: new Date().toISOString() });
		const { fetches, installs } = await update(old, "installs");
		expect(fetches).toBe(1);
		expect(installs).toEqual([release]);
	});

	it("tries a refused release again only after an hour", async () => {
		expect(await update(old, "refuses")).toMatchObject({ warnings: 1 });
		expect(await update(old, "refuses")).toMatchObject({
			fetches: 0,
			installs: [],
			warnings: 0,
		});

		const hourAgo = new Date(Date.now() - 60 * 60_000).toISOString();
		writeBarCheckCache({ checkedAt: hourAgo, updateFailed: true });
		expect((await update(old, "refuses")).installs).toHaveLength(1);
	});

	it("says and remembers nothing when offline", async () => {
		expect(await update(old, "offline")).toMatchObject({
			failed: true,
			installs: [],
			warnings: 0,
		});
		expect(readBarCheckCache()).toBeUndefined();
	});

	it("only remembers a hint for an app that can read runs.json", async () => {
		const first = await update(REGISTRY_VERSION, "installs");
		expect(first).toMatchObject({ fetches: 1, installs: [] });
		expect(readBarCheckCache()?.hintedVersion).toBe("9.0.0");
		expect((await update(REGISTRY_VERSION, "installs")).fetches).toBe(0);
	});
});
