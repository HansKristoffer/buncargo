import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { isRecord } from "hanzio";
import type { AppOverlayConfig } from "../../types";
import { invokingUserIdentity } from "../state-paths";

/**
 * Per-route HTML script overlays served by `hostsd` (`app.overlay`).
 *
 * Kept as a leaf module (no CLI or runtime imports) so `dist/hostsd.js` stays
 * self-contained.
 */

export const OVERLAY_SCRIPT_PATH = "/__buncargo/overlay.js";

/** Maximum byte size for an overlay script served by `hostsd`. */
const MAX_OVERLAY_SCRIPT_BYTES = 5 * 1024 * 1024;

/** Route-level overlay metadata persisted in `~/.buncargo/routes.json`. */
export interface HostsRouteOverlay {
	paths: readonly string[];
	/** Absolute path to the local JavaScript file to serve. */
	script: string;
}

/** Public same-origin URL served by `hostsd` for the `index`th overlay entry. */
function overlayScriptPath(index: number): string {
	return index === 0 ? OVERLAY_SCRIPT_PATH : `/__buncargo/overlay-${index}.js`;
}

/** An app's `overlay` as a list, each `script` resolved against `root`. */
export function normalizeAppOverlays(
	overlay: AppOverlayConfig | readonly AppOverlayConfig[] | undefined,
	root: string,
): HostsRouteOverlay[] {
	return routeOverlaysList(overlay).map(({ paths, script }) => ({
		paths,
		script: resolve(root, script),
	}));
}

/** Validate one {@link HostsRouteOverlay} entry read from `routes.json`. */
function isHostsRouteOverlay(value: unknown): value is HostsRouteOverlay {
	return (
		isRecord(value) &&
		typeof value.script === "string" &&
		isAbsolute(value.script) &&
		Array.isArray(value.paths) &&
		value.paths.length > 0 &&
		value.paths.every((entry): entry is string => typeof entry === "string")
	);
}

/** Validate `route.overlay` from `routes.json` (either one entry or a non-empty array). */
export function isHostsRouteOverlayField(
	value: unknown,
): value is HostsRouteOverlay | HostsRouteOverlay[] {
	if (Array.isArray(value)) {
		return value.length > 0 && value.every(isHostsRouteOverlay);
	}
	return isHostsRouteOverlay(value);
}

/** An `overlay` field (absent, one entry or several) as a list. */
export function routeOverlaysList(
	overlay: HostsRouteOverlay | readonly HostsRouteOverlay[] | undefined,
): HostsRouteOverlay[] {
	return overlay === undefined ? [] : [overlay].flat();
}

function stripTrailingSlash(path: string): string {
	if (path.length > 1 && path.endsWith("/")) return path.slice(0, -1);
	return path;
}

/**
 * Whether `pathname` matches at least one pattern in `patterns`:
 * - `"*"` or `"/*"`: matches every pathname.
 * - `"/prefix/*"`: matches `"/prefix"`, `"/prefix/"`, and `"/prefix/..."`.
 * - Exact `"/path"`: matches `"/path"` (ignoring a trailing slash on non-root paths).
 */
export function matchesOverlayPath(
	pathname: string,
	patterns: readonly string[],
): boolean {
	const normalized = stripTrailingSlash(pathname || "/");
	for (const pattern of patterns) {
		if (pattern === "*" || pattern === "/*") return true;
		if (pattern.endsWith("/*")) {
			const prefix = stripTrailingSlash(pattern.slice(0, -2));
			if (
				prefix === "" ||
				normalized === prefix ||
				normalized.startsWith(`${prefix}/`)
			) {
				return true;
			}
			continue;
		}
		if (normalized === stripTrailingSlash(pattern)) return true;
	}
	return false;
}

/** Script URLs to inject for a request to `pathname`. */
export function matchingOverlayScripts(
	pathname: string,
	overlays: readonly HostsRouteOverlay[],
): string[] {
	return overlays.flatMap((entry, index) =>
		matchesOverlayPath(pathname, entry.paths) ? [overlayScriptPath(index)] : [],
	);
}

/**
 * If `pathname` requests one of this route's overlay script endpoints
 * (`/__buncargo/overlay.js`, `/__buncargo/overlay-1.js`, …), return the
 * corresponding script file path on disk.
 */
export function resolveOverlayScriptFile(
	pathname: string,
	overlays: readonly HostsRouteOverlay[],
): string | undefined {
	return overlays.find((_, index) => pathname === overlayScriptPath(index))
		?.script;
}

/** True when the client's `Accept` header asks for `text/html`. */
export function acceptsHtml(acceptHeader: string | null): boolean {
	return acceptHeader?.toLowerCase().includes("text/html") === true;
}

/** True when an upstream response's `Content-Type` media type is `text/html`. */
export function isHtmlContentType(contentType: string | null): boolean {
	if (!contentType) return false;
	const mime = contentType.split(";", 1)[0]?.trim().toLowerCase();
	return mime === "text/html";
}

/**
 * Inject `<script src="..." defer></script>` tags before the last `</body>`
 * tag in `html`, or append them if `html` has no closing body tag.
 */
export function injectOverlayScripts(
	html: string,
	scriptPaths: readonly string[],
): string {
	if (scriptPaths.length === 0) return html;
	const tags = scriptPaths
		.map((src) => `<script src="${src}" defer></script>`)
		.join("");

	const lastBodyEnd = [...html.matchAll(/<\/body\s*>/gi)].at(-1);
	if (!lastBodyEnd) return `${html}${tags}`;
	const { index } = lastBodyEnd;
	return `${html.slice(0, index)}${tags}${html.slice(index)}`;
}

function overlayErrorResponse(status: number, message: string): Response {
	return new Response(`${message}\n`, {
		status,
		headers: {
			"content-type": "text/plain; charset=utf-8",
			"cache-control": "no-store",
		},
	});
}

/** Which files {@link serveOverlayScript} serves. */
interface OverlayScriptPolicy {
	maxBytes: number;
	/** Who must own the file; `undefined` for a daemon that is not root. */
	ownerUid: number | undefined;
}

/** The running daemon's policy: as root, only the invoking user's files. */
export function daemonOverlayPolicy(): OverlayScriptPolicy {
	const isRoot = process.getuid?.() === 0;
	return {
		maxBytes: MAX_OVERLAY_SCRIPT_BYTES,
		ownerUid: isRoot ? invokingUserIdentity().uid : undefined,
	};
}

/**
 * Serve an overlay script straight from disk on every request so edits take
 * effect on browser reload with no daemon restart.
 *
 * `routes.json` is user-writable while `hostsd` runs as root under
 * launchd/systemd, so this refuses non-absolute paths, non-regular files
 * (FIFOs, devices), oversized files, and any file `ownerUid` does not own.
 */
export async function serveOverlayScript(
	scriptFilePath: string,
	method: string,
	{ maxBytes, ownerUid }: OverlayScriptPolicy,
): Promise<Response> {
	if (!isAbsolute(scriptFilePath)) {
		return overlayErrorResponse(403, "Overlay script path must be absolute");
	}
	if (ownerUid !== undefined && ownerUid <= 0) {
		return overlayErrorResponse(
			403,
			"Overlay script refused without a non-root invoking user",
		);
	}

	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		// O_NONBLOCK prevents a FIFO in user-writable routes.json from hanging hostsd.
		handle = await open(
			scriptFilePath,
			constants.O_RDONLY | constants.O_NONBLOCK,
		);
		const stats = await handle.stat();
		if (!stats.isFile()) {
			return overlayErrorResponse(403, "Overlay script must be a regular file");
		}
		if (ownerUid !== undefined && stats.uid !== ownerUid) {
			return overlayErrorResponse(
				403,
				"Overlay script must be owned by the invoking user",
			);
		}
		if (stats.size > maxBytes) {
			return overlayErrorResponse(413, "Overlay script exceeds size limit");
		}
		const bytes = await handle.readFile();
		if (bytes.byteLength > maxBytes) {
			return overlayErrorResponse(413, "Overlay script exceeds size limit");
		}
		return new Response(method === "HEAD" ? null : bytes, {
			status: 200,
			headers: {
				"content-type": "application/javascript; charset=utf-8",
				"cache-control": "no-store",
				"content-length": String(bytes.byteLength),
			},
		});
	} catch {
		return overlayErrorResponse(404, "Overlay script not found");
	} finally {
		await handle?.close().catch(() => {});
	}
}
