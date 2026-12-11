/**
 * The Firebase suite's temp dir, one per checkout: its `TMPDIR`, where the
 * hub announces itself (`hub-<project id>.json`) and the Functions emulator
 * puts its sockets, the credential isolation's empty `gcloud` config, the
 * `PATH` shims, and the link standing in for a hidden project directory.
 */

import { readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord, safeJsonParse } from "hanzio";
import { isProcessAlive } from "../core/process/lifecycle";
import { tempParentsOverride } from "../core/runtime-flags";
import { workspaceId } from "../core/workspace-identity";

/**
 * Longest Unix domain socket the Functions emulator creates inside `TMPDIR`,
 * and macOS's `sockaddr_un.sun_path` limit (103 bytes + NUL).
 */
const MAX_UNIX_SOCKET_BYTES = 103;
const FUNCTIONS_SOCKET_RESERVE = `/fire_emu_${"0".repeat(16)}.sock`.length;

/**
 * The suite's temp dir, one per checkout (see `appEnv`). Short, under the
 * system's: the Functions emulator puts a Unix socket here, and a socket path
 * past 103 bytes (macOS) is cut off, which a deep worktree's root or a long
 * sandbox `TMPDIR` would do. Falls back to `/tmp` when `tmpdir()` leaves no
 * room for the socket name.
 */
export function emulatorTmpDir(root: string): string {
	const folder = emulatorTmpFolder(root);
	// Where `gc` looks instead of the system's folders, when that is moved
	// (the test preload): the integration's folders go there too.
	const [parent, fallbackParent] = tempParentsOverride() ?? [tmpdir(), "/tmp"];
	const preferred = join(parent ?? tmpdir(), folder);
	const preferredBytes =
		Buffer.byteLength(preferred) + FUNCTIONS_SOCKET_RESERVE;
	if (preferredBytes <= MAX_UNIX_SOCKET_BYTES || process.platform === "win32") {
		return preferred;
	}
	return join(fallbackParent ?? "/tmp", folder);
}

/** The name of the suite's temp dir (see {@link emulatorTmpDir}). */
function emulatorTmpFolder(root: string): string {
	return `bcfb-${workspaceId(root).slice(0, 8)}`;
}

/**
 * Where the link standing in for the project directory may go, preferred
 * first (see `planFunctionsWatch`): the suite's temp dir, then `/tmp` for a
 * `TMPDIR` under a hidden folder.
 */
export function projectLinkDirs(root: string): string[] {
	// None on Windows: a symlink needs Developer Mode there, and the command
	// reads the link's path as a POSIX `"$VAR"`, which cmd.exe never expands.
	if (process.platform === "win32") return [];
	const preferred = emulatorTmpDir(root);
	const parent = tempParentsOverride()?.[1];
	const fallback = join(parent ?? "/tmp", emulatorTmpFolder(root));
	return preferred === fallback ? [preferred] : [preferred, fallback];
}

/**
 * A hub locator whose suite is gone. A suite removes its own on a clean
 * stop; one killed after the stop grace leaves it naming a pid that no
 * longer runs, and the next suite in the checkout reads it as a hub already
 * running. One without a pid cannot be checked and is left to the CLI.
 */
export function isStaleHubLocator(
	content: string,
	isAlive: (pid: number) => boolean,
): boolean {
	const parsed = safeJsonParse(content);
	const pid = parsed.ok && isRecord(parsed.data) ? parsed.data.pid : undefined;
	const known = typeof pid === "number" && Number.isInteger(pid) && pid > 0;
	return known && !isAlive(pid);
}

/**
 * Whether `content` is a hub locator with no usable `pid` field (firebase-tools
 * 13 and 14 write no pid into `hub-<project>.json`).
 */
function hasLiveHubPid(
	content: string,
	isAlive: (pid: number) => boolean,
): boolean {
	const parsed = safeJsonParse(content);
	const pid = parsed.ok && isRecord(parsed.data) ? parsed.data.pid : undefined;
	return (
		typeof pid === "number" && Number.isInteger(pid) && pid > 0 && isAlive(pid)
	);
}

/**
 * Remove stale `hub-<project id>.json` files and dead Functions worker sockets
 * (`fire_emu_*.sock`) from this checkout's temp dir before a spawn (`beforeApp`,
 * including respawns).
 *
 * When `options.projectId` is provided, `hub-<projectId>.json` is also removed
 * if it carries no live pid (firebase-tools 13 and 14 omit `pid`), because the
 * suite for this checkout and project is about to start on its own ports.
 */
export function removeStaleHubLocators(
	dir: string,
	options: { readonly projectId?: string } = {},
): void {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return;
	}
	const ownHub =
		options.projectId !== undefined
			? `hub-${options.projectId}.json`
			: undefined;
	for (const name of names) {
		if (/^fire_emu_.*\.sock$/.test(name)) {
			try {
				rmSync(join(dir, name), { force: true });
			} catch {
				// Already gone or busy: the emulator will create a fresh socket.
			}
			continue;
		}
		if (!/^hub-.+\.json$/.test(name)) continue;
		const path = join(dir, name);
		try {
			const content = readFileSync(path, "utf8");
			const stale =
				isStaleHubLocator(content, isProcessAlive) ||
				(name === ownHub && !hasLiveHubPid(content, isProcessAlive));
			if (stale) {
				rmSync(path, { force: true });
			}
		} catch {
			// Gone already, or unreadable: the CLI reports what it makes of it.
		}
	}
}

/**
 * Mark a folder of the suite's (its temp dir, or the `/tmp` one holding the
 * link to the project) as `root`'s, so `buncargo gc` removes it once the
 * checkout is deleted: its name is only a hash of the root. A hub locator
 * naming a live pid marks it in use; firebase-tools 13 and 14 write none,
 * which is why `gc` also asks its worker sockets and the run registry.
 */
export async function markFirebaseTempDir(
	path: string,
	root: string,
): Promise<void> {
	// Loaded here: `gc`'s half of it stays off the config load's imports.
	const { markCheckoutTempDir } = await import("../core/checkout-temp-dirs");
	markCheckoutTempDir({
		path,
		root,
		owner: "firebase",
		pidFiles: ["hub-*.json"],
	});
}
