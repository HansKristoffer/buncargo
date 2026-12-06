import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "hanzio";
import { shapeKeys } from "./json-shape";
import { isRunEntry, REGISTRY_VERSION } from "./run-registry-read";

/**
 * `menubar/fixtures/runs.v2.json` is the `runs.json` contract BuncargoBar's
 * tests and smoke test decode. A field the TypeScript guard accepts but the
 * fixture never shows is one the Swift side is never tested against, so a
 * `runs.json` change has to reach the fixture to pass here.
 */
const FIXTURE = join(
	import.meta.dir,
	"..",
	"..",
	"menubar",
	"fixtures",
	"runs.v2.json",
);

/** Every object key at any depth of a parsed JSON value. */
function jsonKeys(value: unknown, keys = new Set<string>()): Set<string> {
	if (Array.isArray(value)) {
		for (const item of value) jsonKeys(item, keys);
	} else if (isRecord(value)) {
		for (const [key, child] of Object.entries(value)) {
			keys.add(key);
			jsonKeys(child, keys);
		}
	}
	return keys;
}

describe("runs.json fixture coverage", () => {
	const fixture: unknown = JSON.parse(readFileSync(FIXTURE, "utf8"));

	it("is written at the version the CLI writes", () => {
		expect(isRecord(fixture) && fixture.version).toBe(REGISTRY_VERSION);
	});

	it("names every field the run entry guard accepts", () => {
		const runs = isRecord(fixture) ? fixture.runs : undefined;
		const present = jsonKeys(runs);
		const missing = [...shapeKeys(isRunEntry)]
			.filter((key) => !present.has(key))
			.sort();

		expect(missing).toEqual([]);
	});
});
