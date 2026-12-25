import { describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isRecord } from "hanzio";
import { shapeKeys } from "./json-shape";
import { loadRuns, runLivenessAsync, runPhase } from "./run-registry";
import { getRunsPath, isRunEntry, REGISTRY_VERSION } from "./run-registry-read";
import { useTempHome } from "./test-env.testing";

/**
 * `menubar/fixtures/runs.v2.json` is the `runs.json` contract BuncargoBar's
 * tests and smoke test decode. A field the TypeScript guard accepts but the
 * fixture never shows is one the Swift side is never tested against, so a
 * `runs.json` change has to reach the fixture to pass here.
 */
const FIXTURES = join(import.meta.dir, "..", "..", "menubar", "fixtures");
const FIXTURE = join(FIXTURES, "runs.v2.json");

useTempHome();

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

/** The runs the CLI reads when `contents` is `runs.json`. */
function readRuns(contents: string) {
	mkdirSync(dirname(getRunsPath()), { recursive: true });
	writeFileSync(getRunsPath(), contents);
	return loadRuns({ strict: true });
}

describe("reading the runs.json fixtures", () => {
	it("reads every entry, and only the live run as live", async () => {
		// The fixture's pids are 1, which neither side reads as a run. This
		// process stands in for them, as the smoke test's shell does.
		const pid = `"pid": ${process.pid},`;
		const runs = await readRuns(
			readFileSync(FIXTURE, "utf8").replaceAll('"pid": 1,', pid),
		);
		const alive = await runLivenessAsync(runs);

		// Live; released, which only its lifecycle can hide; and crashed, whose
		// recorded identity is not that of the process its pid belongs to now.
		expect(runs.map(alive)).toEqual([true, false, false]);
		expect(runPhase(runs[1], true)).toBe("released");
		// Every app state the UI renders differently.
		expect(runs[0].apps.map((app) => app.status)).toEqual([
			"ready",
			"starting",
			"reused",
			"failed",
		]);
	});

	it("drops the entries it cannot read and keeps the rest", async () => {
		// The app keeps `unknown-status-session` and shows its unknown
		// statuses as starting; the CLI drops an entry with a status it does
		// not know, as it drops one without `apps`. Both drop an entry
		// without a lifecycle and one whose worktree is not a string.
		const runs = await readRuns(
			readFileSync(join(FIXTURES, "runs.v2.lossy.json"), "utf8"),
		);
		expect(runs.map((run) => run.sessionId)).toEqual([
			"first-valid-session",
			"last-valid-session",
		]);
	});
});
