import { isRecord, isString, pMap, safeJsonParse, toArray } from "hanzio";
import { cliFailure } from "../container-runtime/runtime-cli";
import {
	arrayOf,
	isFiniteNumber,
	nullable,
	object,
	optional,
} from "../core/json-shape";
import type { BuncargoVolume } from "../types";
import { dockerUnixSocketPath, runDockerAsync } from "./binary";
import { askDockerEngine } from "./engine";

/**
 * Reading and removing Docker volumes, for `buncargo prune`.
 *
 * Attribution comes from Compose's own `com.docker.compose.project` label,
 * which Compose writes when it creates the volume. Buncargo adds no labels of
 * its own: changing a volume's definition makes Compose prompt to recreate it,
 * and recreating a volume is exactly the data loss prune exists to avoid.
 */

const LIST_ARGS = [
	"volume",
	"ls",
	"--format",
	'{{.Name}}\t{{.Label "com.docker.compose.project"}}',
];

/**
 * Docker's own name for a volume nobody named: 64 hex characters.
 *
 * These are anonymous volumes, created for a container's unnamed mount and
 * removed with it. A compose file's named volume never looks like this, so
 * they are not buncargo's to reason about, and on a working machine there
 * are hundreds, which would bury the handful that matter.
 */
function isAnonymousVolume(name: string): boolean {
	return /^[0-9a-f]{64}$/.test(name);
}

export function parseDockerVolumeLine(line: string): BuncargoVolume | null {
	const [name, project] = line.split("\t");
	if (!name || isAnonymousVolume(name)) return null;

	return {
		name,
		...(project ? { project } : {}),
		runtime: "docker" as const,
	};
}

export async function listDockerVolumes(
	binary?: string,
): Promise<BuncargoVolume[]> {
	const result = await runDockerAsync(binary, LIST_ARGS);
	if (!result.ok) throw new Error(cliFailure(result, "docker volume ls"));

	return result.stdout
		.trim()
		.split("\n")
		.flatMap((line) => {
			const parsed = parseDockerVolumeLine(line);
			return parsed ? [parsed] : [];
		});
}

/** Docker's sizes are decimal, as `docker system df` prints them. */
const SIZE_UNITS: Record<string, number> = {
	B: 1,
	kB: 1e3,
	MB: 1e6,
	GB: 1e9,
	TB: 1e12,
	PB: 1e15,
};

/** `"2.477kB"` as bytes, or undefined for `"N/A"` and anything unreadable. */
function parseDockerSize(text: string): number | undefined {
	const match = /^([\d.]+)\s*([kMGTP]?B)$/.exec(text.trim());
	const unit = match?.[2] ? SIZE_UNITS[match[2]] : undefined;
	if (!match?.[1] || unit === undefined) return undefined;

	return Math.round(Number(match[1]) * unit);
}

const VOLUME_REMOVE_CONCURRENCY = 6;

/** What the Engine says of its volumes' disk usage; `Size` is -1 when unmeasured. */
const isVolumeUsage = object({
	Volumes: arrayOf(
		object({
			Name: isString,
			UsageData: optional(nullable(object({ Size: isFiniteNumber }))),
		}),
	),
});

/**
 * Each volume's size in bytes. Asked of the Engine where it can be, which
 * walks the volumes alone: `docker system df -v` measures every image,
 * container and build cache too.
 */
export async function readDockerVolumeSizes(
	binary?: string,
): Promise<Map<string, number>> {
	const timeoutMs = 60_000;
	const sizes = new Map<string, number>();
	const unix = dockerUnixSocketPath(binary);
	const path = "/system/df?type=volume";
	const usage =
		unix && (await askDockerEngine(unix, path, isVolumeUsage, { timeoutMs }));
	if (usage) {
		for (const { Name, UsageData } of usage.Volumes) {
			if (UsageData && UsageData.Size >= 0) sizes.set(Name, UsageData.Size);
		}
		return sizes;
	}

	const result = await runDockerAsync(
		binary,
		["system", "df", "-v", "--format", "{{json .Volumes}}"],
		{ timeoutMs },
	);
	if (!result.ok) throw new Error(cliFailure(result, "docker system df"));

	const parsed = safeJsonParse(result.stdout.trim() || "[]");
	if (!parsed.ok) return sizes;

	for (const row of toArray(parsed.data)) {
		if (!isRecord(row)) continue;
		const { Name: name, Size: size } = row;
		if (typeof name !== "string" || typeof size !== "string") continue;
		const bytes = parseDockerSize(size);
		if (bytes !== undefined) sizes.set(name, bytes);
	}
	return sizes;
}

/**
 * Remove volumes with one command per volume so prune can report each failure
 * individually, running independent removals with bounded concurrency.
 */
export async function removeDockerVolumes(
	names: string[],
	binary?: string,
): Promise<{ name: string; error: string }[]> {
	const results = await pMap(
		names,
		async (name) => {
			const result = await runDockerAsync(binary, ["volume", "rm", name], {
				timeoutMs: 30_000,
			});
			if (result.ok) return undefined;
			return { name, error: cliFailure(result, "docker volume rm") };
		},
		{ concurrency: VOLUME_REMOVE_CONCURRENCY },
	);
	return results.filter((entry) => entry !== undefined);
}
