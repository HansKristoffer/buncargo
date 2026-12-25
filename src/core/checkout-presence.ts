import { statSync } from "node:fs";

/**
 * Whether a checkout directory is still there, as far as this user can tell.
 *
 * `deleted` only for `ENOENT`, or `ENOTDIR` when a directory on the way is now a
 * file. Any other failure is `unknown`, which cleanup treats as present:
 * `existsSync` reads another user's unreadable home as gone, and a watchdog
 * would tear down that user's live stacks.
 */
export type CheckoutPresence = "present" | "deleted" | "unknown";

export function checkoutPresence(root: string): CheckoutPresence {
	if (root === "") return "unknown";
	try {
		statSync(root);
		return "present";
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "ENOENT" || code === "ENOTDIR" ? "deleted" : "unknown";
	}
}

/** True only for a checkout confirmed gone. */
export function checkoutDeleted(root: string): boolean {
	return checkoutPresence(root) === "deleted";
}

/** `~/.Trash/…`, or `/Volumes/<disk>/.Trashes/<uid>/…` on another disk. */
const TRASH_PATH = /(^|\/)\.Trash(es)?\//;

/**
 * Whether a process's working directory belongs to a checkout that was
 * thrown away: moved to the Trash (`lsof` then reports the Trash path), or
 * confirmed deleted. Such a process is nobody's dev server any more, the way
 * the sweep treats a deleted checkout's containers.
 */
export function inDiscardedCheckout(dir: string): boolean {
	return TRASH_PATH.test(dir) || checkoutDeleted(dir);
}
