import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Active watcher guarding a clean tracked `next-env.d.ts` from generated imports. */
export interface NextEnvGuard {
	filePath: string;
	content: string;
	isClean: boolean;
	restoring: boolean;
	watcher: fs.FSWatcher | null;
	debounceTimer: ReturnType<typeof setTimeout> | null;
}

const GENERATED_TYPE_IMPORT =
	/^import "\.\/(?:[^"]+\/)?\.next\/dev\/types\/[^"]+\.ts";$/;

/**
 * Restore `next-env.d.ts` when Next 16 appended only generated `.next/dev/types/*.ts`
 * imports to a file that was clean and tracked when the dev server started.
 * Leaves authored edits and branch switches untouched.
 */
export function restoreNextEnvIfChanged(guard: NextEnvGuard | null): void {
	if (!guard || !guard.isClean) return;
	try {
		const current = fs.readFileSync(guard.filePath, "utf8");
		if (current === guard.content) return;
		const previous = new Set(guard.content.split(/\r?\n/));
		const additions = current
			.split(/\r?\n/)
			.filter((line) => !previous.has(line));
		if (
			!additions.length ||
			!additions.every((line) => GENERATED_TYPE_IMPORT.test(line))
		) {
			return;
		}
		const tracked = execFileSync("git", ["show", ":./next-env.d.ts"], {
			cwd: path.dirname(guard.filePath),
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
		if (
			tracked !== guard.content ||
			fs.readFileSync(guard.filePath, "utf8") !== current
		) {
			return;
		}
		guard.restoring = true;
		fs.writeFileSync(guard.filePath, guard.content, "utf8");
		setTimeout(() => {
			guard.restoring = false;
		}, 200).unref();
	} catch {
		guard.restoring = false;
	}
}

/**
 * Watch a Next app's `next-env.d.ts` when it starts clean in git so Next 16's
 * generated dev type imports never dirty the working tree.
 */
export function createNextEnvGuard(cwd: string): NextEnvGuard | null {
	const filePath = path.join(cwd, "next-env.d.ts");
	if (!fs.existsSync(filePath)) return null;
	let content: string;
	try {
		content = fs.readFileSync(filePath, "utf8");
	} catch {
		return null;
	}

	const guard: NextEnvGuard = {
		filePath,
		content,
		isClean: false,
		restoring: false,
		watcher: null,
		debounceTimer: null,
	};

	// Verify git cleanliness asynchronously so startup pays zero git spawn latency.
	execFile(
		"git",
		["status", "--porcelain", "--", filePath],
		{ cwd, encoding: "utf8" },
		(err, stdout) => {
			if (err || stdout.trim().length > 0) return;
			guard.isClean = true;
			restoreNextEnvIfChanged(guard);
			try {
				guard.watcher = fs.watch(filePath, () => {
					if (guard.restoring) return;
					if (guard.debounceTimer) clearTimeout(guard.debounceTimer);
					guard.debounceTimer = setTimeout(() => {
						restoreNextEnvIfChanged(guard);
					}, 150);
					guard.debounceTimer.unref();
				});
				guard.watcher.unref();
			} catch {
				// Ignore watch errors; shutdown still restores.
			}
		},
	);

	return guard;
}

/** Stop watching `next-env.d.ts` and perform a final restoration pass. */
export function closeNextEnvGuard(guard: NextEnvGuard | null): void {
	if (!guard) return;
	if (guard.debounceTimer) clearTimeout(guard.debounceTimer);
	try {
		guard.watcher?.close();
	} catch {
		// Ignore close errors.
	}
	restoreNextEnvIfChanged(guard);
}
