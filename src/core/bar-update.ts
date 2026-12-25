import { isRecord, isString } from "hanzio";
import { readJsonDocumentSync, writeJsonDocumentSync } from "./registry-file";
import { chownToInvokingUser, stateFilePath } from "./state-paths";
import { compareVersions } from "./version";

/**
 * What `buncargo dev` remembers about BuncargoBar releases. Behind a file,
 * because `dev` runs far more often than GitHub's 60 anonymous requests per
 * hour per IP allow.
 */

const BAR_CHECK_FILENAME = "bar-check.json";
const CACHE_VERSION = 2;

/** How long an answer about newer releases holds. */
export const HINT_TTL_MS = 24 * 60 * 60 * 1000;
/** How long a failed update of an app that cannot read `runs.json` is not retried. */
export const REQUIRED_TTL_MS = 60 * 60 * 1000;

export interface BarCheckCache {
	version: number;
	checkedAt: string;
	/** The newest published release. */
	latestVersion?: string;
	/** The version whose hint has already been printed. */
	hintedVersion?: string;
	/** The last check was a required update, and it failed. */
	updateFailed?: boolean;
}

function parseBarCheckCache(value: unknown): BarCheckCache | undefined {
	if (!isRecord(value)) return undefined;
	if (value.version !== CACHE_VERSION) return undefined;
	if (typeof value.checkedAt !== "string") return undefined;
	// A malformed optional field is dropped; it does not reject the cache.
	return {
		version: value.version,
		checkedAt: value.checkedAt,
		...(isString(value.latestVersion) && {
			latestVersion: value.latestVersion,
		}),
		...(isString(value.hintedVersion) && {
			hintedVersion: value.hintedVersion,
		}),
		...(value.updateFailed === true && { updateFailed: true }),
	};
}

export function readBarCheckCache(): BarCheckCache | undefined {
	return readJsonDocumentSync(
		stateFilePath(BAR_CHECK_FILENAME),
		parseBarCheckCache,
	);
}

export function writeBarCheckCache(
	cache: Omit<BarCheckCache, "version">,
): void {
	writeJsonDocumentSync(
		stateFilePath(BAR_CHECK_FILENAME),
		{ version: CACHE_VERSION, ...cache } satisfies BarCheckCache,
		{ afterWrite: chownToInvokingUser },
	);
}

/** The release to tell the user about, once per release. */
export function releaseToHint(versions: {
	/** The installed app's, or `undefined` for an unreadable plist. */
	current: string | undefined;
	latest: string | undefined;
	hinted: string | undefined;
}): string | undefined {
	const { current, latest, hinted } = versions;
	if (!current || !latest || latest === hinted) return undefined;
	return compareVersions(latest, current) > 0 ? latest : undefined;
}

export function isCacheFresh(
	cache: Pick<BarCheckCache, "checkedAt">,
	ttlMs: number,
	now: number = Date.now(),
): boolean {
	const age = now - Date.parse(cache.checkedAt);
	// A clock that moved backwards makes every cache look fresh forever.
	return age >= 0 && age < ttlMs;
}
