import { existsSync, type FSWatcher, statSync, watch } from "node:fs";
import { join, relative, resolve } from "node:path";
import { debounce } from "hanzio";
import type { AppWatchConfig } from "../../types";
import { formatWarn } from "../style";

/**
 * Restarting an app when its files change, with one recursive watcher per
 * path, so the app's own command needs no `--watch`.
 *
 * `bun --watch` keeps about 3,000 descriptors per reload on macOS, which across
 * checkouts exhausts the machine's file table (ENFILE). Here every reload is a
 * fresh process (the supervisor's restart: SIGTERM, wait for the exit, spawn),
 * so nothing accumulates, and the watcher is one FSEvents stream per path.
 */

const DEFAULT_IGNORE = ["**/node_modules/**", "**/.git/**", "**/.buncargo/**"];
const DEFAULT_DEBOUNCE_MS = 50;

/**
 * Whether a changed path, relative to the app's directory, is ignored. Compiled
 * once so each fs event matches without allocating.
 */
export function compileIgnoreMatcher(
	ignore: readonly string[] = [],
): (path: string) => boolean {
	const globs: Bun.Glob[] = [];
	const seen = new Set<string>();
	const add = (pattern: string) => {
		if (seen.has(pattern)) return;
		seen.add(pattern);
		globs.push(new Bun.Glob(pattern));
	};

	for (const pattern of [...DEFAULT_IGNORE, ...ignore]) {
		add(pattern);
		// `dist/**` should also catch `dist` itself.
		const bare = pattern.replace(/\/\*\*$/, "");
		if (bare !== pattern) add(bare);
	}

	return (path: string) => {
		const normalized = path.split("\\").join("/");
		return globs.some((glob) => glob.match(normalized));
	};
}

// Lazy so importing `buncargo/api` under Node (where `Bun` is absent) does not
// touch `Bun.Glob` at module evaluation time.
let cachedDefaultIgnoreMatcher: ((path: string) => boolean) | undefined;
function getDefaultIgnoreMatcher(): (path: string) => boolean {
	cachedDefaultIgnoreMatcher ??= compileIgnoreMatcher();
	return cachedDefaultIgnoreMatcher;
}

function fileSignature(absPath: string): string | undefined {
	try {
		const stat = statSync(absPath, { bigint: true });
		if (stat.isDirectory()) return undefined;
		return `${stat.ino}:${stat.size}:${stat.mtimeNs}`;
	} catch (error) {
		const code =
			error instanceof Error && "code" in error ? error.code : undefined;
		if (code === "ENOENT") return "missing";
		return undefined;
	}
}

/**
 * Collapse a burst of filesystem events into one `onChange` call, and drop
 * late duplicate events (such as macOS FSEvents delivering create + metadata
 * callbacks more than `debounceMs` apart) when the file's stat signature has
 * not changed since the last fire.
 */
export function createChangeCoalescer(input: {
	ignored(path: string): boolean;
	signature(absPath: string): string | undefined;
	debounceMs: number;
	onChange(reason: string): void;
}): {
	schedule(relPath: string, absPath: string): void;
	cancel(): void;
} {
	let changed: string | undefined;
	const pending = new Map<string, string>();
	const lastFired = new Map<string, string>();

	// Names the first file of the burst, not the last.
	const fire = debounce(() => {
		const reason = `${changed} changed`;
		changed = undefined;
		for (const [relPath, absPath] of pending) {
			const sig = input.signature(absPath);
			if (sig !== undefined) lastFired.set(relPath, sig);
			else lastFired.delete(relPath);
		}
		pending.clear();
		input.onChange(reason);
	}, input.debounceMs);

	return {
		schedule(relPath: string, absPath: string) {
			if (input.ignored(relPath)) return;
			const previous = lastFired.get(relPath);
			if (previous !== undefined && input.signature(absPath) === previous) {
				return;
			}
			changed ??= relPath;
			pending.set(relPath, absPath);
			fire();
		},
		cancel() {
			fire.cancel();
			changed = undefined;
			pending.clear();
			lastFired.clear();
		},
	};
}

/**
 * Watch an app's paths until `signal` aborts. `onChange` gets one call per
 * burst of changes (an editor's save is several events), naming a file.
 */
export function watchApp(input: {
	name: string;
	/** The app's working directory: `paths` and `ignore` are relative to it. */
	dir: string;
	config: AppWatchConfig;
	signal: AbortSignal;
	onChange(reason: string): void;
}): void {
	const { dir, config, signal } = input;
	const watchers: FSWatcher[] = [];
	const ignored = config.ignore?.length
		? compileIgnoreMatcher(config.ignore)
		: getDefaultIgnoreMatcher();
	const coalescer = createChangeCoalescer({
		ignored,
		signature: fileSignature,
		debounceMs: config.debounceMs ?? DEFAULT_DEBOUNCE_MS,
		onChange: (reason) => {
			if (!signal.aborted) input.onChange(reason);
		},
	});

	for (const path of config.paths) {
		const target = resolve(dir, path);
		if (!existsSync(target)) {
			console.warn(
				formatWarn(`${input.name}: watch path ${path} does not exist`),
			);
			continue;
		}

		const watcher = watch(target, { recursive: true }, (_event, filename) => {
			if (signal.aborted) return;
			const absPath = filename ? join(target, String(filename)) : target;
			coalescer.schedule(relative(dir, absPath), absPath);
		});

		watcher.on("error", (error) => {
			console.warn(
				formatWarn(`${input.name}: watching ${path} failed: ${error.message}`),
			);
		});

		watchers.push(watcher);
	}

	signal.addEventListener(
		"abort",
		() => {
			coalescer.cancel();
			for (const watcher of watchers) watcher.close();
		},
		{ once: true },
	);
}
