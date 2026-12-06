import { describe, expect, it } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { useTempDirs } from "../test-env.testing";
import { missingWatchPaths } from "./watch-paths";

const tempDir = useTempDirs();

describe("missingWatchPaths", () => {
	// Kanpla's task had `cwd: "apps/backend"` and `paths: ["apps/backend/pages-tanstack"]`:
	// the watcher looked one `apps/backend` too deep, and route edits never regenerated the tree.
	it("names a path that resolves to nothing, where it resolved and its base", () => {
		const root = tempDir("buncargo-watch-paths-");
		mkdirSync(join(root, "apps", "backend", "pages-tanstack"), {
			recursive: true,
		});
		mkdirSync(join(root, "libs"));

		expect(
			missingWatchPaths(root, [
				{
					field: "tasks.adminRoutes.watch.paths",
					paths: ["pages-tanstack", "apps/backend/pages-tanstack"],
					cwd: "apps/backend",
					base: "the task's cwd",
				},
				{
					field: "functionsBuild.watch.paths",
					paths: ["libs", "apps/functions/src"],
					cwd: undefined,
					base: "functionsBuild.cwd",
				},
			]),
		).toEqual([
			'tasks.adminRoutes.watch.paths "apps/backend/pages-tanstack": apps/backend/apps/backend/pages-tanstack does not exist (relative to the task\'s cwd apps/backend)',
			'functionsBuild.watch.paths "apps/functions/src": apps/functions/src does not exist (relative to the root)',
		]);
	});
});
