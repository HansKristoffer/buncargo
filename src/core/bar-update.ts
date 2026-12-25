import { isRecord, isString } from "hanzio";
import type { InstalledBarInfo } from "./menubar";
import { readJsonDocumentSync, writeJsonDocumentSync } from "./registry-file";
import { chownToInvokingUser, stateFilePath } from "./state-paths";
import { compareVersions } from "./version";

/**
 * Whether the installed BuncargoBar is too old. The CLI is its only updater
 * (see `core/menubar.ts`): it updates an app that cannot decode this CLI's
 * `runs.json` (its menu is empty) without asking, and only hints at a newer
 * release otherwise. The answer is cached: `dev` runs far more often than
 * GitHub's 60 anonymous requests per hour per IP allow.
 */

const BAR_CHECK_FILENAME = "bar-check.json";
const CACHE_VERSION = 2;

/** Normal cadence. The app being one release behind is not urgent. */
const HINT_TTL_MS = 24 * 60 * 60 * 1000;
/** When the app cannot read the registry at all, a day-old answer is too old. */
const REQUIRED_TTL_MS = 60 * 60 * 1000;

export interface BarCheckCache {
	version: number;
	checkedAt: string;
	/** The newest published release. */
	latestVersion?: string;
	/** The version whose hint has already been printed. */
	hintedVersion?: string;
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

export type BarUpdateDecision =
	/** Nothing to do, and nothing to say. */
	| { action: "none" }
	/** The app cannot read this CLI's registry. Update it now. */
	| { action: "update" }
	/** A newer release exists and the user has not been told about it yet. */
	| { action: "hint"; version: string };

export interface BarUpdateInput {
	installed: InstalledBarInfo | undefined;
	/** `REGISTRY_VERSION` from the run registry, the version this CLI writes. */
	cliRegistryVersion: number;
	/** Newest published release, when one is known. */
	latestVersion?: string;
	/** `hintedVersion` from the cache. */
	hintedVersion?: string;
}

/** The whole policy, as a pure function, apart from fetching and printing. */
export function decideBarUpdate(input: BarUpdateInput): BarUpdateDecision {
	const { installed, cliRegistryVersion, latestVersion, hintedVersion } = input;

	// Not installed is the offer's business, not the updater's.
	if (!installed) return { action: "none" };

	if (installed.registryVersion < cliRegistryVersion) {
		return { action: "update" };
	}

	const current = installed.version;
	if (!current || !latestVersion) return { action: "none" };
	if (compareVersions(latestVersion, current) <= 0) return { action: "none" };
	// Once per release: a hint that reappears on every `dev` is noise.
	if (hintedVersion === latestVersion) return { action: "none" };
	return { action: "hint", version: latestVersion };
}

/** Whether the cached answer is still good enough to skip the network. */
export function isCacheFresh(
	cache: BarCheckCache | undefined,
	options: { required: boolean; now?: number },
): boolean {
	if (!cache) return false;

	const checkedAt = Date.parse(cache.checkedAt);
	if (Number.isNaN(checkedAt)) return false;

	const age = (options.now ?? Date.now()) - checkedAt;

	// A clock that moved backwards makes every cache look fresh forever.
	if (age < 0) return false;
	return age < (options.required ? REQUIRED_TTL_MS : HINT_TTL_MS);
}
