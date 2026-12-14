import { isRecord, pMap, safeJsonParse, toArray } from "hanzio";
import type { BuncargoVolume } from "../types";
import { dockerUnixSocketPath, runDockerAsync } from "./binary";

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
	if (!result.ok) {
		throw new Error(
			result.stderr.trim() || `docker volume ls exited ${result.exitCode}`,
		);
	}

	return result.stdout
		.trim()
		.split("\n")
		.filter(Boolean)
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

/**
 * Query only volume disk usage directly over the Docker Engine Unix socket
 * (`GET /system/df?type=volume`) so Docker does not walk all images,
 * containers, and BuildKit cache as `docker system df -v` does.
 */
async function readVolumeSizesViaSocket(
	socketPath: string,
): Promise<Map<string, number> | undefined> {
	try {
		const response = await fetch("http://localhost/system/df?type=volume", {
			unix: socketPath,
			signal: AbortSignal.timeout(60_000),
		});
		if (!response.ok) return undefined;
		const body = await response.json();
		if (!isRecord(body) || !Array.isArray(body.Volumes)) return undefined;

		const sizes = new Map<string, number>();
		for (const row of body.Volumes) {
			if (!isRecord(row) || typeof row.Name !== "string") continue;
			const usage = isRecord(row.UsageData) ? row.UsageData : undefined;
			if (typeof usage?.Size === "number" && usage.Size >= 0) {
				sizes.set(row.Name, usage.Size);
			}
		}
		return sizes;
	} catch {
		return undefined;
	}
}

/** Each volume's size in bytes, via the Engine socket or `docker system df -v`. */
export async function readDockerVolumeSizes(
	binary?: string,
): Promise<Map<string, number>> {
	const socketPath = dockerUnixSocketPath(binary);
	if (socketPath) {
		const direct = await readVolumeSizesViaSocket(socketPath);
		if (direct) return direct;
	}

	const result = await runDockerAsync(
		binary,
		["system", "df", "-v", "--format", "{{json .Volumes}}"],
		{ timeoutMs: 60_000 },
	);
	if (!result.ok) {
		throw new Error(
			result.stderr.trim() || `docker system df exited ${result.exitCode}`,
		);
	}

	const parsed = safeJsonParse(result.stdout.trim() || "[]");
	const sizes = new Map<string, number>();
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
			return {
				name,
				error:
					result.stderr.trim() || `docker volume rm exited ${result.exitCode}`,
			};
		},
		{ concurrency: VOLUME_REMOVE_CONCURRENCY },
	);
	return results.filter((entry) => entry !== undefined);
}
