import type { AppOptions } from "../types/app";

/** What {@link nextApp} takes: an app's options, with `next dev`'s instead of a command. */
export interface NextAppOptions extends Omit<
	AppOptions,
	"devCommand" | "port"
> {
	/** The port it serves on, as written in the config (moved by the offset). */
	port: number;
	/**
	 * How to run Next from the app's `cwd`: `"next"` (default), or
	 * `"pnpm exec next"` where `next` is not on `PATH`.
	 */
	next?: string;
	/**
	 * More arguments for `next dev`: `["--turbopack"]` on a Next that does
	 * not default to it, `["--experimental-https"]`. Turbopack is yours to pick.
	 */
	args?: readonly string[];
	/**
	 * The command around `next dev`, given the command `nextApp` built:
	 * `(dev) => \`${dev} | pnpm exec pino-pretty\`` to pipe its logs.
	 */
	wrap?: (command: string) => string;
}

/** {@link nextApp}'s result: the app as the config takes it. */
export type NextApp<T extends NextAppOptions> = Omit<
	T,
	"next" | "args" | "wrap"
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
 * A Next.js app, started the way `next dev` needs under buncargo:
 *
 * ```ts
 * import { nextApp } from "buncargo/next";
 * apps: { web: nextApp({ cwd: "apps/web", port: 3000 }) }
 * ```
 *
 * - `next dev --port=$PORT --hostname=$HOST`: `next dev` reads no `HOST`, so
 *   without the flag it listens on every interface whatever `host` says.
 * - `host: "127.0.0.1"`, off the network; the named hosts and Tailscale Serve
 *   still reach it. Pass `host` to change it.
 * - `readyWhen: /Ready in/`: Next compiles a route on its first request, so a
 *   health request would be slow and count as the app's first visit.
 * - `NEXT_TELEMETRY_DISABLED=1` unless the app's env (or the shell) sets it:
 *   no telemetry from a dev run, and no blocked `telemetry.nextjs.org`
 *   requests behind the egress guard.
 * - `warm` (an app option every app takes) requests pages once the app is
 *   ready, so the first visit does not pay for compiling them.
 *
 * Everything else (`secrets`, `requiredApps`, `envVars`, …) is passed on as
 * given, and given values win over these.
 */
export function nextApp<const T extends NextAppOptions>(
	options: T,
): NextApp<T> {
	const { next = "next", args = [], wrap, ...rest } = options;
	const nextDev = [
		NEXT_TELEMETRY_OFF,
		next,
		"dev",
		"--port=$PORT",
		"--hostname=$HOST",
		...args,
	].join(" ");
	const devCommand = wrap ? wrap(nextDev) : nextDev;
	return { host: "127.0.0.1", readyWhen: /Ready in/, ...rest, devCommand };
}
