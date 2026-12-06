import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import type { ResolvedLinkConfig } from "../types";
import { watchLinks } from "./link-watch";
import { writeJsonDocument } from "./registry-file";
import type { RunEntry } from "./run-registry";
import { runApp, siblingRun } from "./run-registry.testing";
import { getStateDir } from "./state-paths";
import { until, useTempHome } from "./test-env.testing";

const home = useTempHome();

describe("watchLinks", () => {
	it("ignores starting transitions and fires when a linked run settles ready or goes down", async () => {
		const monoRoot = mkdtempSync(join(home(), "watch-mono-"));
		const backendRoot = mkdtempSync(join(home(), "watch-backend-"));
		const sentinelRoot = mkdtempSync(join(home(), "watch-sentinel-"));
		const runsPath = join(getStateDir(), "runs.json");
		// A second link whose every change fires: each step changes it or the
		// backend, so the event after a write shows what that write fired,
		// without sleeping to see that nothing did.
		const linksConfig: Record<string, ResolvedLinkConfig> = {
			backend: { project: "kanpla-backend", apps: ["core"] },
			sentinel: { project: "sentinel", apps: ["core"] },
		};
		const sentinel = siblingRun({
			root: sentinelRoot,
			projectPrefix: "sentinel",
			projectName: "sentinel-main",
		});
		const writeRuns = (runs: RunEntry[]) =>
			writeJsonDocument(runsPath, { version: 2, runs });

		await writeRuns([]);

		const controller = new AbortController();
		const events: string[][] = [];
		const nextEvent = async () => {
			const count = events.length + 1;
			await until(() => events.length >= count, { what: `event ${count}` });
			return events.at(-1);
		};
		try {
			watchLinks({
				root: monoRoot,
				linksConfig,
				signal: controller.signal,
				debounceMs: 30,
				onChange: (aliases) => {
					events.push([...aliases]);
				},
			});

			// 1. A "starting" backend does not fire.
			await writeRuns([
				siblingRun({
					root: backendRoot,
					apps: [runApp("core", 8180, { status: "starting" })],
				}),
				sentinel,
			]);
			expect(await nextEvent()).toEqual(["sentinel"]);

			// 2. Settling to "ready" fires.
			const readyRun = siblingRun({ root: backendRoot });
			await writeRuns([readyRun, sentinel]);
			expect(await nextEvent()).toEqual(["backend"]);

			// 3. Rewriting identical ready data does not re-fire.
			await writeRuns([readyRun]);
			expect(await nextEvent()).toEqual(["sentinel"]);

			// 4. Removing the linked run fires a transition back to "down".
			await writeRuns([]);
			expect(await nextEvent()).toEqual(["backend"]);
			expect(events).toHaveLength(4);
		} finally {
			controller.abort();
		}
	});
});
