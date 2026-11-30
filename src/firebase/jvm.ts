import { existsSync } from "node:fs";
import { join } from "node:path";

const GIB = 1024 ** 3;
const MIN_AUTO_HEAP_GIB = 1;
const MAX_AUTO_HEAP_GIB = 8;
const EXPLICIT_HEAP_PATTERN = /^(?:-Xmx)?[1-9]\d*[kmgKMG]?$/;

/**
 * Whether `JAVA_HOME` points to a missing or broken JDK (no `bin/java`).
 * The Pub/Sub and Firestore emulators fail if `JAVA_HOME` is stale even when a
 * working `java` is on `PATH`.
 */
export function isBrokenJavaHome(
	javaHome: string | undefined,
	exists: (path: string) => boolean = existsSync,
	platform: NodeJS.Platform = process.platform,
): boolean {
	if (!javaHome || !javaHome.trim()) return false;
	const binary = platform === "win32" ? "java.exe" : "java";
	return !exists(join(javaHome.trim(), "bin", binary));
}

/** Empty `CLOUDSDK_CONFIG` directory inside this checkout's emulator temp dir. */
export function emulatorCloudSdkDir(emulatorTmpDirectory: string): string {
	return join(emulatorTmpDirectory, "gcloud");
}

/**
 * Resolve `javaHeap` to a JVM size string (`"4g"`, `"6g"`), or `undefined`
 * when unset. `"auto"` takes half of `totalMemoryBytes` in GiB, floored and
 * clamped to `1g..8g`. Rejects malformed values at config time.
 */
export function resolveJavaHeap(
	javaHeap: string | undefined,
	totalMemoryBytes: number,
): string | undefined {
	if (javaHeap === undefined) return undefined;
	const trimmed = javaHeap.trim();
	if (!trimmed) return undefined;
	if (trimmed === "auto") {
		const halfGib = Math.floor(totalMemoryBytes / GIB / 2);
		const clamped = Math.min(
			MAX_AUTO_HEAP_GIB,
			Math.max(MIN_AUTO_HEAP_GIB, halfGib),
		);
		return `${clamped}g`;
	}

	if (!EXPLICIT_HEAP_PATTERN.test(trimmed)) {
		throw new Error(
			`Invalid firebase() javaHeap "${trimmed}". Expected "auto" or a JVM heap size such as "2g", "4096m", or "6g".`,
		);
	}

	return trimmed.replace(/^-Xmx/, "");
}

const XMX_PATTERN = /(?:^|\s)-Xmx\S*/;

/** JVM option variables a `-Xmx` in which beats the one buncargo would pass. */
const JVM_OPTION_VARIABLES = [
	"JAVA_TOOL_OPTIONS",
	"JDK_JAVA_OPTIONS",
	"_JAVA_OPTIONS",
] as const;

/** Whether a JVM options string sets the max heap. */
export function hasHeapFlag(options: string | undefined): boolean {
	return XMX_PATTERN.test(options ?? "");
}

/** Whether one of the JVM's own option variables in `env` already sets `-Xmx`. */
export function setsJavaHeap(
	env: Readonly<Record<string, string | undefined>>,
): boolean {
	return JVM_OPTION_VARIABLES.some((key) => hasHeapFlag(env[key]));
}

/**
 * Append `-Xmx<heap>` to a JVM options string while preserving its flags;
 * `existing` unchanged when it already sets `-Xmx`.
 */
export function mergeHeapFlag(
	existing: string | undefined,
	heap: string,
): string {
	const current = existing?.trim() ?? "";
	if (XMX_PATTERN.test(current)) return current;
	const flag = heap.startsWith("-Xmx") ? heap : `-Xmx${heap}`;
	return current ? `${current} ${flag}` : flag;
}
