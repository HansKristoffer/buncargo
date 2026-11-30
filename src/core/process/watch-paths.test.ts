import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "../test-env.testing";
import { missingWatchPaths } from "./watch-paths";

describe("missingWatchPaths", () => {
	// Kanpla's task had `cwd: "apps/backend"` and `paths: ["apps/backend/pages-tanstack"]`:
	// the watcher looked one `apps/backend` too deep, and route edits never regenerated the tree.
	it("names a path that resolves to nothing, where it resolved and its base", () => {
		const root = mkdtempSync(join(tmpdir(), "buncargo-watch-paths-"));
		try {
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
		} finally {
			removeTempDir(root);
		}
	});
});
