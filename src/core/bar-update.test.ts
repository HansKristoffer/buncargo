import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
	type BarUpdateInput,
	decideBarUpdate,
	isCacheFresh,
	readBarCheckCache,
} from "./bar-update";
import { stateFilePath } from "./state-paths";
import { useTempHome } from "./test-env.testing";

const installed = (registryVersion: number, version?: string) => ({
	path: "/Applications/BuncargoBar.app",
	version,
	registryVersion,
});

const decide = (overrides: Partial<BarUpdateInput> = {}) =>
	decideBarUpdate({
		installed: installed(1, "0.2.0"),
		cliRegistryVersion: 1,
		...overrides,
	});

describe("decideBarUpdate", () => {
	it("says nothing when the app is not installed", () => {
		// Installing is the first-run offer's job; the updater stays out of it.
		expect(decide({ installed: undefined, latestVersion: "9.9.9" })).toEqual({
			action: "none",
		});
	});

	it("updates when the app cannot read this CLI's registry", () => {
		expect(
			decide({ installed: installed(1, "0.2.0"), cliRegistryVersion: 2 }),
		).toEqual({ action: "update" });
	});

	it("hints once when a newer release exists", () => {
		expect(decide({ latestVersion: "0.4.0" })).toEqual({
			action: "hint",
			version: "0.4.0",
		});
		expect(decide({ latestVersion: "0.4.0", hintedVersion: "0.4.0" })).toEqual({
			action: "none",
		});
		// A newer release than the one already hinted speaks up again.
		expect(decide({ latestVersion: "0.5.0", hintedVersion: "0.4.0" })).toEqual({
			action: "hint",
			version: "0.5.0",
		});
	});

	it("stays quiet when the app is current or ahead", () => {
		expect(decide({ latestVersion: "0.2.0" })).toEqual({ action: "none" });
		expect(decide({ latestVersion: "0.1.0" })).toEqual({ action: "none" });
	});

	it("stays quiet when the installed version is unreadable", () => {
		expect(
			decide({ installed: installed(1, undefined), latestVersion: "9.9.9" }),
		).toEqual({ action: "none" });
	});
});

describe("isCacheFresh", () => {
	const now = Date.parse("2026-09-06T12:00:00.000Z");
	const at = (iso: string) => ({ version: 2, checkedAt: iso });

	it("expires the hint tier after a day and the required tier after an hour", () => {
		const twoHoursAgo = at("2026-09-06T10:00:00.000Z");
		expect(isCacheFresh(twoHoursAgo, { required: false, now })).toBe(true);
		expect(isCacheFresh(twoHoursAgo, { required: true, now })).toBe(false);

		const twoDaysAgo = at("2026-09-04T12:00:00.000Z");
		expect(isCacheFresh(twoDaysAgo, { required: false, now })).toBe(false);
	});

	it("refuses a missing, unparseable or future cache", () => {
		expect(isCacheFresh(undefined, { required: false, now })).toBe(false);
		expect(isCacheFresh(at("not a date"), { required: false, now })).toBe(
			false,
		);
		// A clock that jumped back would otherwise freeze the check forever.
		expect(
			isCacheFresh(at("2026-09-07T12:00:00.000Z"), { required: false, now }),
		).toBe(false);
	});
});

describe("readBarCheckCache", () => {
	useTempHome();

	const write = (document: unknown) => {
		const path = stateFilePath("bar-check.json");
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify(document));
	};
	const checkedAt = "2026-09-05T12:00:00.000Z";

	it("refuses a cache of another version or without checkedAt", () => {
		write({ version: 1, checkedAt });
		expect(readBarCheckCache()).toBeUndefined();
		write({ version: 2, checkedAt: 1 });
		expect(readBarCheckCache()).toBeUndefined();
	});

	it("keeps a cache whose optional fields are malformed, without them", () => {
		write({
			version: 2,
			checkedAt,
			latestVersion: 1,
			hintedVersion: 1,
		});
		expect(readBarCheckCache()).toEqual({ version: 2, checkedAt });
	});
});
