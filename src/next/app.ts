import { existsSync } from "node:fs";
import { availableParallelism, homedir, loadavg } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AppOptions } from "../types/app";

function defaultCompileCacheDir(): string {
	return join(homedir(), ".buncargo", "cache", "node-compile");
}

function shellDoubleQuote(value: string): string {
	return value.replace(/(["$`\\])/g, "\\$1");
}

/** Resolve a standalone Next dev runtime asset under `next/assets/`. */
export function nextAssetPath(file: string): string {
	const base = dirname(fileURLToPath(import.meta.url));
	const direct = join(base, "assets", file);
	if (existsSync(direct)) return direct;
	return join(base, "next", "assets", file);
}

/** What {@link nextApp} takes: an app's options, with `next dev`'s instead of a command. */
export interface NextAppOptions extends Omit<
	AppOptions,
	"devCommand" | "port"
> {
	/** The port it serves on, as written in the config (moved by the offset). */
	port: number;
	/**
	 * How to run Next from the app's `cwd`. Defaults to `./node_modules/.bin/next`
	 * when executable, falling back to `next` on `PATH` — avoiding an idle
	 * `pnpm exec` wrapper process per worktree.
	 */
	next?: string;
	/**
	 * More arguments for `next dev`: `["--turbopack"]` on a Next that does
	 * not default to it, `["--experimental-https"]`. Turbopack is yours to pick.
	 */
	args?: readonly string[];
	/**
	 * Cap Turbopack's worker threads (`TURBO_TASKS_AVAILABLE_PARALLELISM` and
	 * `TOKIO_WORKER_THREADS`) when unset in the app's env or shell, preventing
	 * many worktrees on high-core hosts from spawning hundreds of competing
	 * threads. Default: load-aware scaling up to 16 on high-core hosts. Set
	 * `false` to leave uncapped.
	 */
	concurrency?: number | false;
	/**
	 * Directory for Node's persistent V8 bytecode cache (`NODE_COMPILE_CACHE`)
	 * when unset in the app's env or shell. Default: buncargo's shared
	 * `~/.buncargo/cache/node-compile`. Set `false` to disable.
	 */
	compileCache?: string | false;
	/**
	 * Load buncargo's dependency-free Next dev adapter (`NEXT_ADAPTER_PATH`)
	 * when unset, auto-enabling Rust React Compiler on Next 16.3+, modularizing
	 * installed `@fortawesome/*-svg-icons` packs (imports and re-exports), and
	 * transpiling `react-day-picker` when paired with `date-fns`. Default: true.
	 */
	adapter?: boolean;
	/**
	 * Preload buncargo's cross-worktree Tailwind v3 / PostCSS full-CSS and token
	 * cache (`~/.buncargo/cache/tailwind`) via `NODE_OPTIONS`. Auto-skips apps
	 * without Tailwind v3 or with custom PostCSS pipelines. Default: true.
	 */
	tailwindCache?: boolean;
	/**
	 * Seed `.next/dev/cache/turbopack` from clean ancestor worktree snapshots
	 * under `~/.buncargo/cache/next/` and publish after warming. Default: true.
	 */
	turbopackCache?: boolean;
	/**
	 * Watch a clean tracked `next-env.d.ts` and restore it when Next 16 appends
	 * only generated `.next/dev/types/*.ts` imports. Default: true.
	 */
	preserveNextEnv?: boolean;
	/**
	 * Learn compiled route templates and precompile them via Next 16's local
	 * `/_next/mcp` `compile_route` endpoint after warming. Default: true.
	 */
	routeHints?: boolean;
	/**
	 * The command around `next dev`, given the command `nextApp` built:
	 * `(dev) => \`${dev} | pnpm exec pino-pretty\`` to pipe its logs.
	 */
	wrap?: (command: string) => string;
}

/** {@link nextApp}'s result: the app as the config takes it. */
export type NextApp<T extends NextAppOptions> = Omit<
	T,
	| "next"
	| "args"
	| "wrap"
	| "concurrency"
	| "compileCache"
	| "adapter"
	| "tailwindCache"
	| "turbopackCache"
	| "preserveNextEnv"
	| "routeHints"
> & {
	devCommand: string;
	host: string;
	readyWhen: RegExp;
	nextDev?: AppOptions["nextDev"];
};

/**
 * `next dev`'s telemetry off, for the shell that runs it: only when unset, so
 * a value the app's env or the shell gives wins.
 */
export const NEXT_TELEMETRY_OFF =
	// biome-ignore lint/suspicious/noTemplateCurlyInString: a shell expansion, not a template.
	"NEXT_TELEMETRY_DISABLED=${NEXT_TELEMETRY_DISABLED-1}";

/**
 * Resolve `./node_modules/.bin/next` directly from the app's `cwd` when
 * executable, falling back to `next` on `PATH`, without spawning a package
 * manager wrapper process.
 */
export const NEXT_LOCAL_BIN =
	"$([ -x ./node_modules/.bin/next ] && echo ./node_modules/.bin/next || echo next)";

/**
 * Default Turbopack / Tokio thread cap per Next dev server across worktrees.
 * Scales up to 16 threads on idle high-core hosts (where Turbopack throughput
 * peaks) while backing off gracefully when host CPU load is high.
 */
export function defaultNextConcurrency(
	cpus = availableParallelism(),
	load1m = loadavg()[0] ?? 0,
): number {
	if (cpus <= 4) return Math.max(1, cpus);
	if (cpus < 16) return Math.max(4, Math.min(8, Math.floor(cpus / 2)));
	const maxForHost = Math.min(16, Math.max(8, Math.floor(cpus / 2)));
	const headroom = Math.max(4, Math.floor(cpus - load1m));
	return Math.max(4, Math.min(maxForHost, headroom));
}

/** Shell env defaults for Turbopack worker threads, yielding to any explicit setting. */
export function nextConcurrencyEnv(concurrency: number): string {
	return [
		`TURBO_TASKS_AVAILABLE_PARALLELISM=\${TURBO_TASKS_AVAILABLE_PARALLELISM-${concurrency}}`,
		`TOKIO_WORKER_THREADS=\${TOKIO_WORKER_THREADS-${concurrency}}`,
	].join(" ");
}

/** Shell env default for Node's V8 bytecode cache, yielding to any explicit setting. */
export function nextCompileCacheEnv(dir = defaultCompileCacheDir()): string {
	const escaped = shellDoubleQuote(dir);
	return `NODE_COMPILE_CACHE="\${NODE_COMPILE_CACHE-${escaped}}"`;
}

/** Shell env default for buncargo's Next dev adapter, yielding to any explicit setting. */
export function nextAdapterEnv(
	adapterPath = nextAssetPath("dev-adapter.mjs"),
): string {
	const escaped = shellDoubleQuote(adapterPath);
	return `NEXT_ADAPTER_PATH="\${NEXT_ADAPTER_PATH-${escaped}}"`;
}

/** Shell env default appending buncargo's Tailwind/PostCSS cache preload to `NODE_OPTIONS`. */
export function nextTailwindCacheEnv(
	preloadPath = nextAssetPath("tailwind-cache.cjs"),
): string {
	const escaped = shellDoubleQuote(preloadPath);
	return `NODE_OPTIONS="\${NODE_OPTIONS:+$NODE_OPTIONS }--require=\\"${escaped}\\""`;
}

/**
 * A Next.js app, started the way `next dev` needs under buncargo:
 *
 * ```ts
 * import { nextApp } from "buncargo/next";
 * apps: { web: nextApp({ cwd: "apps/web", port: 3000 }) }
 * ```
 *
 * - Runs `./node_modules/.bin/next` directly when present in `cwd` (else
 *   `next` on `PATH`), avoiding an idle `pnpm` wrapper process.
 * - `next dev --port=$PORT --hostname=$HOST`: `next dev` reads no `HOST`, so
 *   without the flag it listens on every interface whatever `host` says.
 * - `host: "127.0.0.1"`, off the network; the named hosts and Tailscale Serve
 *   still reach it. Pass `host` to change it.
 * - `readyWhen: /Ready in/`: Next compiles a route on its first request, so a
 *   health request would be slow and count as the app's first visit.
 * - `NEXT_TELEMETRY_DISABLED=1` unless the app's env (or the shell) sets it:
 *   no telemetry from a dev run, and no blocked `telemetry.nextjs.org`
 *   requests behind the egress guard.
 * - `TURBO_TASKS_AVAILABLE_PARALLELISM` and `TOKIO_WORKER_THREADS` capped to
 *   `concurrency` (load-aware default up to 16 on high-core hosts) unless
 *   already set, so concurrent worktrees do not thrash busy hosts.
 * - `NODE_COMPILE_CACHE` pointed at buncargo's shared V8 bytecode cache unless
 *   already set (or `compileCache: false`), speeding up Next/PostCSS worker boot.
 * - `warm` (an app option every app takes) requests pages once the app is
 *   ready, so the first visit does not pay for compiling them.
 *
 * Everything else (`secrets`, `requiredApps`, `envVars`, …) is passed on as
 * given, and given values win over these.
 */
export function nextApp<const T extends NextAppOptions>(
	options: T,
): NextApp<T> {
	const {
		next = NEXT_LOCAL_BIN,
		args = [],
		wrap,
		concurrency = defaultNextConcurrency(),
		compileCache = defaultCompileCacheDir(),
		adapter = true,
		tailwindCache = true,
		turbopackCache = true,
		preserveNextEnv = true,
		routeHints = true,
		...rest
	} = options;
	if (
		concurrency !== false &&
		(!Number.isInteger(concurrency) || concurrency < 1)
	) {
		throw new RangeError(
			`nextApp concurrency must be a positive integer or false (received ${String(concurrency)})`,
		);
	}
	const adapterPath = adapter ? nextAssetPath("dev-adapter.mjs") : undefined;
	const envPrefix = [
		NEXT_TELEMETRY_OFF,
		...(concurrency === false ? [] : [nextConcurrencyEnv(concurrency)]),
		...(compileCache === false ? [] : [nextCompileCacheEnv(compileCache)]),
		...(adapterPath ? [nextAdapterEnv(adapterPath)] : []),
		...(tailwindCache ? [nextTailwindCacheEnv()] : []),
	].join(" ");
	const nextCmd = [
		next,
		"dev",
		"--port=$PORT",
		"--hostname=$HOST",
		...args,
	].join(" ");
	const devCommand = wrap
		? wrap(`${envPrefix} ${nextCmd}`)
		: `${envPrefix} exec ${nextCmd}`;
	const nextDev =
		turbopackCache || preserveNextEnv || routeHints
			? {
					turbopackCache,
					preserveNextEnv,
					routeHints,
					...(adapterPath ? { adapterPath } : {}),
				}
			: undefined;
	return {
		host: "127.0.0.1",
		readyWhen: /Ready in/,
		...(nextDev ? { nextDev } : {}),
		...rest,
		devCommand,
	};
}
