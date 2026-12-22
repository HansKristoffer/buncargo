import { existsSync } from "node:fs";
import { join } from "node:path";
import { clamp, isOneOf, recordFromKeys } from "hanzio";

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

/** The emulators that run on a JVM; the rest run on Node or a native binary. */
export const JAVA_EMULATORS = [
	"firestore",
	"pubsub",
	"storage",
	"database",
] as const;

const JAVA_HEAP_KEYS = ["default", ...JAVA_EMULATORS] as const;
type JavaHeapKey = (typeof JAVA_HEAP_KEYS)[number];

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

/** Resolved per-emulator JVM heap sizes (`"2g"`, `"512m"`), at least one of them. */
export type ResolvedJavaHeapPlan = Readonly<
	Partial<Record<JavaHeapKey, string>>
>;

/** What buncargo passes the emulators' JVMs. */
export interface JvmOptions {
	readonly heap: ResolvedJavaHeapPlan | undefined;
	readonly flags: readonly string[];
}

/**
 * Whether `JAVA_HOME` points to a missing or broken JDK (no `bin/java`).
 * The Pub/Sub and Firestore emulators fail if `JAVA_HOME` is stale even when a
 * working `java` is on `PATH`.
 */
export function isBrokenJavaHome(javaHome: string | undefined): boolean {
	const home = javaHome?.trim();
	if (!home) return false;
	const binary = process.platform === "win32" ? "java.exe" : "java";
	return !existsSync(join(home, "bin", binary));
}

/** Empty `CLOUDSDK_CONFIG` directory inside this checkout's emulator temp dir. */
export function emulatorCloudSdkDir(emulatorTmpDirectory: string): string {
	return join(emulatorTmpDirectory, "gcloud");
}

/**
 * One `javaHeap` value as a JVM size (`"2g"`, `"512m"`), or `undefined` when
 * blank. `"auto"` gives Firestore (and unknown JVMs) a quarter of
 * `totalMemoryBytes` in GiB, floored and clamped to `1g..2g` so multi-worktree
 * hosts do not reserve huge heaps per emulator, and the others `"512m"`.
 * Rejects malformed values at config time.
 */
function resolveHeapSize(
	key: JavaHeapKey,
	value: string | undefined,
	totalMemoryBytes: number,
): string | undefined {
	const size = value?.trim();
	if (!size) return undefined;
	if (size === "auto") {
		if (key !== "default" && key !== "firestore") {
			return AUTO_LIGHT_EMULATOR_HEAP;
		}
		const quarterGib = Math.floor(totalMemoryBytes / GIB / 4);
		return `${clamp(quarterGib, MIN_AUTO_HEAP_GIB, MAX_AUTO_HEAP_GIB)}g`;
	}

	if (!EXPLICIT_HEAP_PATTERN.test(size)) {
		throw new Error(
			`Invalid firebase() javaHeap "${size}". Expected "auto" or a JVM heap size such as "2g", "4096m", or "512m".`,
		);
	}
	return size.replace(/^-Xmx/, "");
}

/**
 * Resolve `firebase({ javaHeap })` to per-emulator heap sizes, one string
 * standing for every emulator, or `undefined` when it sets none.
 */
export function resolveJavaHeapPlan(
	javaHeap: JavaHeapOption | undefined,
	totalMemoryBytes: number,
): ResolvedJavaHeapPlan | undefined {
	if (javaHeap === undefined) return undefined;
	const byEmulator: JavaHeapByEmulator =
		typeof javaHeap === "string"
			? recordFromKeys(JAVA_HEAP_KEYS, () => javaHeap)
			: javaHeap;

	const unknown = Object.keys(byEmulator).find(
		(key) => !isOneOf(JAVA_HEAP_KEYS, key),
	);
	if (unknown !== undefined) {
		throw new Error(
			`Invalid firebase() javaHeap key "${unknown}". Expected one of: ${JAVA_HEAP_KEYS.join(", ")}.`,
		);
	}

	const plan: Partial<Record<JavaHeapKey, string>> = {};
	for (const key of JAVA_HEAP_KEYS) {
		const size = resolveHeapSize(key, byEmulator[key], totalMemoryBytes);
		if (size) plan[key] = size;
	}
	return Object.keys(plan).length > 0 ? plan : undefined;
}

/** Human-readable description of a resolved heap plan for OOM hints. */
export function describeJavaHeap(plan: ResolvedJavaHeapPlan): string {
	const named: JavaHeapKey[] = JAVA_EMULATORS.filter((name) => plan[name]);
	// `default` is what the emulators the plan does not name get.
	if (plan.default && named.length < JAVA_EMULATORS.length) {
		named.push("default");
	}
	const sizes = named.map((key) => plan[key]);
	const [first] = sizes;
	if (first && sizes.every((size) => size === first)) return first;
	return named.map((key) => `${key}=${plan[key]}`).join(", ");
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

/** Whether one of the JVM's own option variables in `env` already sets `-Xmx`. */
export function setsJavaHeap(
	env: Readonly<Record<string, string | undefined>>,
): boolean {
	return JVM_OPTION_VARIABLES.some((key) => XMX_PATTERN.test(env[key] ?? ""));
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
 * `existing` with the JVM `flags` appended whose option neither it nor
 * `inherited` (such as `JAVA_OPTS` or `JAVA_TOOL_OPTIONS`) already sets.
 * `undefined` when that adds nothing.
 */
export function mergeJvmFlags(
	existing: string | undefined,
	flags: readonly string[],
	inherited: readonly (string | undefined)[] = [],
): string | undefined {
	const current = existing?.trim() ?? "";
	const taken = [current, ...inherited].filter(Boolean).join(" ");
	const added: string[] = [];
	for (const flag of flags) {
		if (!optionsHaveFlag(`${taken} ${added.join(" ")}`, flag)) added.push(flag);
	}
	if (added.length === 0) return undefined;
	return [current, ...added].filter(Boolean).join(" ");
}

/**
 * The variables that carry `jvm` where the `java` shim does not: the heap in
 * `JAVA_TOOL_OPTIONS` without a shim (Windows, or no `java` on `PATH`), which
 * the JVM echoes, and all of it for the Pub/Sub emulator when `JAVA_HOME` is
 * set. Its launcher runs `$JAVA_HOME/bin/java` then, not the shim, and passes
 * `CLOUD_PUBSUB_EMULATOR_OPTS` (after `$JAVA_OPTS`) as arguments.
 */
export function unshimmedJvmEnv(
	jvm: JvmOptions,
	shimmed: boolean,
	env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
	const { heap, flags } = jvm;
	const fallbackHeap = heap?.default ?? heap?.firestore;
	const toolOptions =
		fallbackHeap && !shimmed
			? mergeJvmFlags(env.JAVA_TOOL_OPTIONS, [`-Xmx${fallbackHeap}`])
			: undefined;

	const pubsubHeap = heap?.pubsub ?? heap?.default;
	const pubsubOptions =
		env.JAVA_HOME?.trim() && !isBrokenJavaHome(env.JAVA_HOME)
			? mergeJvmFlags(
					env.CLOUD_PUBSUB_EMULATOR_OPTS,
					[...(pubsubHeap ? [`-Xmx${pubsubHeap}`] : []), ...flags],
					[env.JAVA_OPTS, ...JVM_OPTION_VARIABLES.map((key) => env[key])],
				)
			: undefined;

	return {
		...(toolOptions ? { JAVA_TOOL_OPTIONS: toolOptions } : {}),
		...(pubsubOptions ? { CLOUD_PUBSUB_EMULATOR_OPTS: pubsubOptions } : {}),
	};
}
