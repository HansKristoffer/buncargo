import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isCacheFresh, readBarCheckCache, releaseToHint } from "./bar-update";
import { stateFilePath } from "./state-paths";
import { useTempHome } from "./test-env.testing";

describe("releaseToHint", () => {
	it.each([
		["a newer release", "0.2.0", "0.4.0", undefined, "0.4.0"],
		["a release already hinted at", "0.2.0", "0.4.0", "0.4.0", undefined],
		["a newer one than the hinted", "0.2.0", "0.5.0", "0.4.0", "0.5.0"],
		["the current release", "0.2.0", "0.2.0", undefined, undefined],
		["an older release", "0.2.0", "0.1.0", undefined, undefined],
		["no known release", "0.2.0", undefined, undefined, undefined],
		["an unreadable version", undefined, "9.9.9", undefined, undefined],
	])("%s", (_name, current, latest, hinted, expected) => {
		expect(releaseToHint({ current, latest, hinted })).toBe(expected);
	});
});

describe("isCacheFresh", () => {
	it.each([
		["inside the ttl", "2026-09-06T11:00:00.001Z", true],
		["at the ttl", "2026-09-06T11:00:00.000Z", false],
		["unparseable", "not a date", false],
		// A clock that jumped back would otherwise freeze the check forever.
		["in the future", "2026-09-07T12:00:00.000Z", false],
	])("%s", (_name, checkedAt, expected) => {
		const now = Date.parse("2026-09-06T12:00:00.000Z");
		expect(isCacheFresh({ checkedAt }, 60 * 60_000, now)).toBe(expected);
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
