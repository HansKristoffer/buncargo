import { existsSync } from "node:fs";
import { join } from "node:path";

const GIB = 1024 ** 3;
const MIN_AUTO_HEAP_GIB = 1;
const MAX_AUTO_HEAP_GIB = 2;
/** Heap for lightweight JVM emulators (Pub/Sub, Storage rules, Realtime Database) under `"auto"`. */
const AUTO_LIGHT_EMULATOR_HEAP = "512m";
const EXPLICIT_HEAP_PATTERN = /^(?:-Xmx)?[1-9]\d*[kmgKMG]?$/;

/**
 * Default JVM tuning flags for Firebase emulators:
 * - `-XX:ActiveProcessorCount=2`: bounds GC, JIT compiler, and ForkJoin thread
 *   pools on high-core hosts (otherwise each emulator spawns dozens of threads
 *   per worktree).
 * - `-XX:TieredStopAtLevel=1`: disables C2 JIT compilation, cutting emulator
 *   boot time and CPU spikes on short-lived local dev runs.
 */
export const DEFAULT_JVM_FLAGS: readonly string[] = [
	"-XX:ActiveProcessorCount=2",
	"-XX:TieredStopAtLevel=1",
];

const JAVA_HEAP_KEYS = new Set<string>([
	"default",
	"firestore",
	"pubsub",
	"storage",
	"database",
]);

/** Per-emulator heap configuration for `firebase({ javaHeap })`. */
export interface JavaHeapByEmulator {
	/** Fallback heap for any JVM emulator not named below. */
	default?: "auto" | (string & {});
	/** Max heap for the Firestore emulator. */
	firestore?: "auto" | (string & {});
	/** Max heap for the Pub/Sub emulator. */
	pubsub?: "auto" | (string & {});
	/** Max heap for the Cloud Storage rules runtime. */
	storage?: "auto" | (string & {});
	/** Max heap for the Realtime Database emulator. */
	database?: "auto" | (string & {});
}

/** Max heap option for `firebase({ javaHeap })`: `"auto"`, a single size, or per-emulator sizes. */
export type JavaHeapOption = "auto" | (string & {}) | JavaHeapByEmulator;

/** Resolved per-emulator JVM heap sizes (`"2g"`, `"512m"`). */
export interface ResolvedJavaHeapPlan {
	readonly default?: string;
	readonly firestore?: string;
	readonly pubsub?: string;
	readonly storage?: string;
	readonly database?: string;
}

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
 * Resolve a single `javaHeap` string to a JVM size string (`"2g"`, `"512m"`),
 * or `undefined` when unset. `"auto"` takes a quarter of `totalMemoryBytes` in
 * GiB, floored and clamped to `1g..2g` so multi-worktree hosts do not reserve
 * huge heaps per emulator. Rejects malformed values at config time.
 */
function resolveJavaHeap(
	javaHeap: string | undefined,
	totalMemoryBytes: number,
): string | undefined {
	if (javaHeap === undefined) return undefined;
	const trimmed = javaHeap.trim();
	if (!trimmed) return undefined;
	if (trimmed === "auto") {
		const quarterGib = Math.floor(totalMemoryBytes / GIB / 4);
		const clamped = Math.min(
			MAX_AUTO_HEAP_GIB,
			Math.max(MIN_AUTO_HEAP_GIB, quarterGib),
		);
		return `${clamped}g`;
	}

	if (!EXPLICIT_HEAP_PATTERN.test(trimmed)) {
		throw new Error(
			`Invalid firebase() javaHeap "${trimmed}". Expected "auto" or a JVM heap size such as "2g", "4096m", or "512m".`,
		);
	}

	return trimmed.replace(/^-Xmx/, "");
}

/**
 * Resolve `firebase({ javaHeap })` to per-emulator heap sizes, or `undefined`
 * when unset. `"auto"` gives Firestore (and unknown JVMs) `1g..2g` and caps
 * Pub/Sub, Storage and Realtime Database at `"512m"`.
 */
export function resolveJavaHeapPlan(
	javaHeap: JavaHeapOption | undefined,
	totalMemoryBytes: number,
): ResolvedJavaHeapPlan | undefined {
	if (javaHeap === undefined) return undefined;
	if (typeof javaHeap === "string") {
		const trimmed = javaHeap.trim();
		if (!trimmed) return undefined;
		if (trimmed === "auto") {
			const main = resolveJavaHeap("auto", totalMemoryBytes);
			return {
				default: main,
				firestore: main,
				pubsub: AUTO_LIGHT_EMULATOR_HEAP,
				storage: AUTO_LIGHT_EMULATOR_HEAP,
				database: AUTO_LIGHT_EMULATOR_HEAP,
			};
		}
		const size = resolveJavaHeap(trimmed, totalMemoryBytes);
		return size
			? {
					default: size,
					firestore: size,
					pubsub: size,
					storage: size,
					database: size,
				}
			: undefined;
	}

	for (const key of Object.keys(javaHeap)) {
		if (!JAVA_HEAP_KEYS.has(key)) {
			throw new Error(
				`Invalid firebase() javaHeap key "${key}". Expected one of: default, firestore, pubsub, storage, database.`,
			);
		}
	}

	const resolveEntry = (
		value: string | undefined,
		light: boolean,
	): string | undefined => {
		if (value === undefined) return undefined;
		const trimmed = value.trim();
		if (!trimmed) return undefined;
		if (trimmed === "auto") {
			return light
				? AUTO_LIGHT_EMULATOR_HEAP
				: resolveJavaHeap("auto", totalMemoryBytes);
		}
		return resolveJavaHeap(trimmed, totalMemoryBytes);
	};

	const plan: ResolvedJavaHeapPlan = {
		...(javaHeap.default !== undefined
			? { default: resolveEntry(javaHeap.default, false) }
			: {}),
		...(javaHeap.firestore !== undefined
			? { firestore: resolveEntry(javaHeap.firestore, false) }
			: {}),
		...(javaHeap.pubsub !== undefined
			? { pubsub: resolveEntry(javaHeap.pubsub, true) }
			: {}),
		...(javaHeap.storage !== undefined
			? { storage: resolveEntry(javaHeap.storage, true) }
			: {}),
		...(javaHeap.database !== undefined
			? { database: resolveEntry(javaHeap.database, true) }
			: {}),
	};

	return Object.values(plan).some((value) => value !== undefined)
		? plan
		: undefined;
}

/** Human-readable description of a resolved heap plan for OOM hints. */
export function describeJavaHeap(plan: ResolvedJavaHeapPlan): string {
	const allNamed =
		plan.firestore !== undefined &&
		plan.pubsub !== undefined &&
		plan.storage !== undefined &&
		plan.database !== undefined;
	const entries = (
		["firestore", "pubsub", "storage", "database", "default"] as const
	).flatMap((key) => {
		if (key === "default" && allNamed) return [];
		const value = plan[key];
		return value ? ([[key, value]] as const) : [];
	});
	const unique = new Set(entries.map(([, value]) => value));
	const [only] = unique;
	if (unique.size === 1 && only !== undefined) return only;
	return entries.map(([key, value]) => `${key}=${value}`).join(", ");
}

/**
 * Validate and resolve `firebase({ javaFlags })`. Defaults to
 * {@link DEFAULT_JVM_FLAGS}; `false` disables all tuning flags.
 */
export function resolveJavaFlags(
	javaFlags: readonly string[] | false | undefined,
): readonly string[] {
	if (javaFlags === false) return [];
	if (javaFlags === undefined) return DEFAULT_JVM_FLAGS;

	return javaFlags.map((raw) => {
		const flag = raw.trim();
		if (!flag || /\s/.test(flag)) {
			throw new Error(
				`Invalid firebase() javaFlags entry "${raw}". Each entry must be a single non-empty JVM flag without whitespace.`,
			);
		}
		if (/^-Xmx/i.test(flag)) {
			throw new Error(
				`Invalid firebase() javaFlags entry "${raw}": set heap sizes through javaHeap instead of -Xmx in javaFlags.`,
			);
		}
		return flag;
	});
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
 * Pattern strings a shell `case` uses to detect whether `flag` (or a
 * conflicting setting for the same JVM option) is already present in a
 * space-padded options string.
 */
export function jvmFlagMatchPatterns(flag: string): string[] {
	if (flag.startsWith("-Xmx")) return [" -Xmx"];
	if (flag.startsWith("-Xms")) return [" -Xms"];
	const xxValue = /^-XX:([A-Za-z0-9_]+)=/.exec(flag);
	if (xxValue) return [` -XX:${xxValue[1]}=`];
	const xxBool = /^-XX:[+-]([A-Za-z0-9_]+)$/.exec(flag);
	if (xxBool) return [` -XX:+${xxBool[1]} `, ` -XX:-${xxBool[1]} `];
	const prop = /^-D([^=\s]+)=/.exec(flag);
	if (prop) return [` -D${prop[1]}=`];
	return [` ${flag} `];
}

/** Whether `options` (a whitespace-separated JVM options string) already sets `flag`'s option. */
function optionsHaveFlag(options: string, flag: string): boolean {
	const padded = ` ${options.replace(/\s+/g, " ").trim()} `;
	return jvmFlagMatchPatterns(flag).some((pattern) => padded.includes(pattern));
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

/**
 * Append JVM `flags` to `existing`, skipping any flag whose option is already
 * configured in `existing` or `inherited` (such as `JAVA_OPTS` or
 * `JAVA_TOOL_OPTIONS`). Returns `undefined` when nothing is added and
 * `existing` was unset.
 */
export function mergeJvmFlags(
	existing: string | undefined,
	flags: readonly string[],
	inherited: readonly (string | undefined)[] = [],
): string | undefined {
	const current = existing?.trim() ?? "";
	const combined = [current, ...inherited].filter(Boolean).join(" ");
	const added: string[] = [];
	for (const flag of flags) {
		if (!optionsHaveFlag(`${combined} ${added.join(" ")}`, flag)) {
			added.push(flag);
		}
	}
	if (added.length === 0) return current || undefined;
	return current ? `${current} ${added.join(" ")}` : added.join(" ");
}
