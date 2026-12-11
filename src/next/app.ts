import { availableParallelism } from "node:os";
import type { AppOptions } from "../types/app";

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
	 * threads. Default: `min(4, cpus)`. Set `false` to leave uncapped.
	 */
	concurrency?: number | false;
	/**
	 * The command around `next dev`, given the command `nextApp` built:
	 * `(dev) => \`${dev} | pnpm exec pino-pretty\`` to pipe its logs.
	 */
	wrap?: (command: string) => string;
}

/** {@link nextApp}'s result: the app as the config takes it. */
export type NextApp<T extends NextAppOptions> = Omit<
	T,
	"next" | "args" | "wrap" | "concurrency"
> & {
	devCommand: string;
	host: string;
	readyWhen: RegExp;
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

/** Default Turbopack / Tokio thread cap per Next dev server across worktrees. */
export function defaultNextConcurrency(cpus = availableParallelism()): number {
	return Math.max(1, Math.min(4, cpus));
}

/** Shell env defaults for Turbopack worker threads, yielding to any explicit setting. */
export function nextConcurrencyEnv(concurrency: number): string {
	return [
		`TURBO_TASKS_AVAILABLE_PARALLELISM=\${TURBO_TASKS_AVAILABLE_PARALLELISM-${concurrency}}`,
		`TOKIO_WORKER_THREADS=\${TOKIO_WORKER_THREADS-${concurrency}}`,
	].join(" ");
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
 *   `concurrency` (default `min(4, cpus)`) unless already set, so concurrent
 *   worktrees do not thrash high-core hosts.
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
	const envPrefix = [
		NEXT_TELEMETRY_OFF,
		...(concurrency === false ? [] : [nextConcurrencyEnv(concurrency)]),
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
	return { host: "127.0.0.1", readyWhen: /Ready in/, ...rest, devCommand };
}
