/**
 * When a buncargo command last ran in a checkout, for a detached run's idle
 * limit (`run-limits.ts`). Paid by every command, so it is one file's mtime: no
 * fork, lock or JSON. Nothing is created in a directory without `.buncargo/`,
 * which has never had a run.
 */

import { existsSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { getProjectStateDir, projectStateFilePath } from "./state-paths";

const COMMAND_FILE = "last-command";

/**
 * Mark that a buncargo command ran in a checkout, given as its run records
 * it (`resolveConfigLocation`). Never throws.
 */
export function noteCheckoutCommand(root: string): void {
	try {
		const file = projectStateFilePath(root, COMMAND_FILE);
		const now = new Date();

		try {
			utimesSync(file, now, now);
		} catch {
			if (existsSync(getProjectStateDir(root))) writeFileSync(file, "");
		}
	} catch {
		// A command that cannot mark the checkout still runs.
	}
}

/** When a buncargo command last ran in `root` (epoch ms), if one ever did. */
export function lastCheckoutCommandAt(root: string): number | undefined {
	try {
		return statSync(projectStateFilePath(root, COMMAND_FILE)).mtimeMs;
	} catch {
		return undefined;
	}
}
