import fs from "node:fs";
import path from "node:path";
import { git } from "../core/git";

/** Active watcher guarding `next-env.d.ts` from generated imports. */
export interface NextEnvGuard {
	filePath: string;
	content: string;
	/** @deprecated Always true from `createNextEnvGuard`; `false` skips the restore. */
	isClean: boolean;
	/** @deprecated Always false. */
	restoring: boolean;
	watcher: fs.FSWatcher | null;
	debounceTimer: ReturnType<typeof setTimeout> | null;
}

const GENERATED_TYPE_IMPORT =
	/^import "\.\/(?:[^"]+\/)?\.next\/dev\/types\/[^"]+\.ts";$/;

/**
 * Restore `next-env.d.ts` when Next 16 appended only generated `.next/dev/types/*.ts`
 * imports to what the dev server started with, while git's index still holds that.
 * Leaves authored edits and branch switches untouched.
 */
export function restoreNextEnvIfChanged(guard: NextEnvGuard | null): void {
	if (!guard?.isClean) return;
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
		const tracked = git(path.dirname(guard.filePath), [
			"show",
			":./next-env.d.ts",
		]);
		if (!tracked.ok || tracked.stdout !== guard.content) return;
		// An edit made while git ran is the author's.
		if (fs.readFileSync(guard.filePath, "utf8") !== current) return;
		fs.writeFileSync(guard.filePath, guard.content, "utf8");
	} catch {
		// Deleted or unreadable: nothing to restore.
	}
}

/**
 * Watch a Next app's `next-env.d.ts` so Next 16's generated dev type imports
 * never dirty the working tree. Asks git only once the file changes.
 */
export function createNextEnvGuard(cwd: string): NextEnvGuard | null {
	const filePath = path.join(cwd, "next-env.d.ts");
	let content: string;
	try {
		content = fs.readFileSync(filePath, "utf8");
	} catch {
		return null;
	}

	const guard: NextEnvGuard = {
		filePath,
		content,
		isClean: true,
		restoring: false,
		watcher: null,
		debounceTimer: null,
	};

	try {
		guard.watcher = fs.watch(filePath, () => {
			if (guard.debounceTimer) clearTimeout(guard.debounceTimer);
			guard.debounceTimer = setTimeout(
				() => restoreNextEnvIfChanged(guard),
				150,
			);
			guard.debounceTimer.unref();
		});
		guard.watcher.unref();
	} catch {
		// Ignore watch errors; shutdown still restores.
	}

	return guard;
}

/** Stop watching `next-env.d.ts` and perform a final restoration pass. */
export function closeNextEnvGuard(guard: NextEnvGuard | null): void {
	if (!guard) return;
	if (guard.debounceTimer) clearTimeout(guard.debounceTimer);
	guard.watcher?.close();
	restoreNextEnvIfChanged(guard);
}
