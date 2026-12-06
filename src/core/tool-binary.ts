import { accessSync, constants, existsSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { isRecord } from "hanzio";
import { readJsonDocumentSync } from "./registry-file";
import { stateFilePath } from "./state-paths";

/**
 * Locating the external binaries buncargo shells out to (`mkcert`,
 * `cloudflared`): an explicit env override wins, then a copy already on `PATH`,
 * then the version-pinned download cache.
 */

export interface ToolBinaryResolution {
	/** Path to spawn. With source `"cache"` the file may not be downloaded yet. */
	path: string;
	source: "override" | "path" | "cache";
	/** Whether something exists at `path` right now. */
	exists: boolean;
}

/**
 * Download target for a tool, under `~/.buncargo/bin`.
 *
 * Beside the certificates and the registry rather than in `tmpdir()`: macOS
 * clears `$TMPDIR`, and a cache that disappears takes named hosts down with it.
 * A run that has to widen the certificate for a new worktree hostname finds
 * no `mkcert` and falls back to `localhost:port`.
 */
export function toolCachePath(fileName: string): string {
	return join(stateFilePath("bin"), fileName);
}

export function resolveToolBinary(options: {
	/** Env override, already validated (see `runtime-flags`). */
	override?: string;
	/** Version-pinned download cache path. */
	cachePath: string;
	/** Binary name to look up on `PATH`; omit to skip the lookup. */
	pathCommand?: string;
}): ToolBinaryResolution {
	const { override, cachePath, pathCommand } = options;

	if (override) {
		const path = resolve(override);
		return { path, source: "override", exists: existsSync(path) };
	}

	if (pathCommand) {
		const fromPath = lookupOnPath(pathCommand);
		if (fromPath) {
			return { path: fromPath, source: "path", exists: true };
		}
	}

	return { path: cachePath, source: "cache", exists: existsSync(cachePath) };
}

function isExecutableFile(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * Find `command` on `PATH`, without spawning anything.
 *
 * This used to shell out to `command -v`. That is a builtin, so it looked
 * free, but it is still a fork and an exec of a shell, and a `buncargo dev`
 * reaches this for `docker`, `container` and `mkcert` before it has started
 * anything. Reading `PATH` directly answers the same question with a handful
 * of `access` calls.
 */
export function lookupOnPath(
	command: string,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	// A path rather than a bare name is not a PATH lookup at all.
	if (command.includes("/")) {
		const path = isAbsolute(command) ? command : resolve(command);
		return isExecutableFile(path) ? path : undefined;
	}

	for (const directory of (env.PATH ?? "").split(delimiter)) {
		if (!directory) continue;
		const candidate = join(directory, command);
		if (isExecutableFile(candidate)) return candidate;
	}

	return undefined;
}

/** Stat-based receipt check keeps tool verification off ordinary warm startup. */
export function toolBinaryFingerprint(path: string): string {
	const stat = statSync(path);
	const isExecutable = (stat.mode & 0o111) !== 0;
	if (!stat.isFile() || stat.size === 0 || !isExecutable) return "invalid";

	return `${process.platform}:${process.arch}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

export function isInstalledTool(path: string, identity?: string): boolean {
	try {
		const receipt = readJsonDocumentSync(`${path}.installed.json`, isRecord);
		const actual = toolBinaryFingerprint(path);
		return (
			actual !== "invalid" &&
			receipt?.version === 1 &&
			(!identity || receipt.identity === identity) &&
			receipt.fingerprint === actual
		);
	} catch {
		return false;
	}
}
