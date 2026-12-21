import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { CONNECT_ORIGIN } from "./connect/origin";

/**
 * Every environment variable buncargo reads, in one place.
 *
 * Each getter takes the environment explicitly (defaulting to `process.env`) so
 * behavior is testable without mutating the real process, and so nothing is
 * captured at import time - a flag set by the CLI before a call still applies.
 */

function readTrimmed(env: NodeJS.ProcessEnv, name: string): string | undefined {
	const raw = env[name]?.trim();
	return raw ? raw : undefined;
}

/** Workspace identity injected into app processes by the dev environment. */
export function devWorkspaceId(
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	return readTrimmed(env, "BUNCARGO_WORKSPACE_ID");
}

/** Read an integer of at least `min`, falling back to `fallback` when unset or unusable. */
function readInt(
	env: NodeJS.ProcessEnv,
	name: string,
	fallback: number,
	min = 0,
): number {
	const raw = readTrimmed(env, name);
	if (raw === undefined) return fallback;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

/** Resolve a binary path override, failing loudly when it points nowhere. */
function readBinaryOverride(
	env: NodeJS.ProcessEnv,
	name: string,
): string | undefined {
	const override = readTrimmed(env, name);
	if (override && !existsSync(override)) {
		throw new Error(`${name} does not exist: ${override}`);
	}
	return override;
}

/**
 * Every environment variable that can mean "this is CI".
 *
 * Exported so a test that needs to look like a developer's machine can clear
 * all of them: clearing `CI` alone is not enough, since GitHub Actions also
 * sets `GITHUB_ACTIONS`.
 */
export const CI_ENV_VARS = [
	"CI",
	"GITHUB_ACTIONS",
	"GITLAB_CI",
	"CIRCLECI",
	"JENKINS_URL",
] as const;

/** What each of {@link CI_ENV_VARS} says when it means CI: Jenkins sets a URL. */
const CI_SIGNALS: Record<
	(typeof CI_ENV_VARS)[number],
	(value: string | undefined) => boolean
> = {
	CI: (value) => value === "true" || value === "1",
	GITHUB_ACTIONS: (value) => value === "true",
	GITLAB_CI: (value) => value === "true",
	CIRCLECI: (value) => value === "true",
	JENKINS_URL: (value) => value !== undefined,
};

/**
 * Detect a CI environment.
 *
 * This is the single definition; named hosts, Docker auto-start, and server
 * readiness timeouts all key off it, so they cannot disagree per provider.
 */
export function isCI(env: NodeJS.ProcessEnv = process.env): boolean {
	return CI_ENV_VARS.some((name) => CI_SIGNALS[name](env[name]));
}

/**
 * GitHub Actions in particular: its log reads `::group::` and `::error::`
 * workflow commands.
 */
export function isGitHubActions(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.GITHUB_ACTIONS === "true";
}

/** `BUNCARGO_BAR=0` - turn the menu bar offer off without persisting a decline. */
export function barOfferOptedOut(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return env.BUNCARGO_BAR === "0";
}

/** `BUNCARGO_NEXT_STOCK=1` - bypass buncargo's Next.js dev adapter and caches. */
export function nextStockModeEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return env.BUNCARGO_NEXT_STOCK === "1";
}

/**
 * `BUNCARGO_CLI_NAME` - the wrapper command name shown in user-facing hints
 * (e.g. `kanpla-buncargo`), defaulting to `"buncargo"`.
 */
export function cliName(env: NodeJS.ProcessEnv = process.env): string {
	const raw = readTrimmed(env, "BUNCARGO_CLI_NAME");
	if (!raw) return "buncargo";
	const hasControl = [...raw].some(
		(c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127,
	);
	return hasControl ? "buncargo" : raw;
}

const CLI_SUBCOMMANDS =
	"dev|start|up|stop|down|restart|send|status|ls|ps|logs|wait|url|open|env|exec|run|sql|prisma|check|typecheck|predeploy|generate|build|ports|secrets|files|links|connect|doctor|setup|prune|gc|slot|ci|hosts|bar|help|version";
const BUNCARGO_COMMAND_RE = new RegExp(
	`(?<![/.@-])\\bbuncargo(?=\\s+(?:(?:${CLI_SUBCOMMANDS})\\b|<|--|-h\\b|-v\\b))`,
	"g",
);
const BUNCARGO_RUNS_RE = /(?<![/.@-])\bbuncargo(?=\s+runs(?:\s+--|\s*`|$))/g;

/**
 * Replace `bunx buncargo` / `buncargo <cmd>` occurrences with `BUNCARGO_CLI_NAME`
 * when a wrapper CLI is configured; leaves repo URLs, `.buncargo/` paths, and
 * package imports untouched.
 */
export function interpolateCliName(
	text: string,
	env: NodeJS.ProcessEnv = process.env,
): string {
	const bin = cliName(env);
	if (bin === "buncargo") return text;
	return text
		.replace(/\bbunx buncargo\b/g, bin)
		.replace(BUNCARGO_COMMAND_RE, bin)
		.replace(BUNCARGO_RUNS_RE, bin)
		.replace(/^(Usage: )buncargo\b/gm, `$1${bin}`);
}

/** `BUNCARGO_CONFIG` - explicit path to a dev.config.ts/.js file, overriding auto-discovery. */
export const CONFIG_PATH_ENV = "BUNCARGO_CONFIG";

export function configPathOverride(
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	return readTrimmed(env, CONFIG_PATH_ENV);
}

/** `BUNCARGO_PORT_OFFSET` - hard port offset that skips hashing and probing. */
export const PORT_OFFSET_ENV = "BUNCARGO_PORT_OFFSET";

export function portOffsetOverride(
	env: NodeJS.ProcessEnv = process.env,
): number | undefined {
	const raw = env[PORT_OFFSET_ENV];
	if (!raw) return undefined;
	const offset = Number(raw);
	if (!Number.isInteger(offset) || offset < 0 || offset > 10_000) {
		throw new Error(
			`BUNCARGO_PORT_OFFSET must be an integer between 0 and 10000, received "${raw}"`,
		);
	}
	return offset;
}

/** `BUNCARGO_PORT_MODE` - override `options.portMode` (`"offset"` or `"slab"`). */
const PORT_MODE_ENV = "BUNCARGO_PORT_MODE";

export function portModeOverride(
	env: NodeJS.ProcessEnv = process.env,
): "offset" | "slab" | undefined {
	const raw = readTrimmed(env, PORT_MODE_ENV);
	if (raw === undefined) return undefined;
	if (raw === "offset" || raw === "slab") return raw;
	throw new Error(
		`BUNCARGO_PORT_MODE must be "offset" or "slab", received "${raw}"`,
	);
}

/**
 * Effective port allocation mode: `BUNCARGO_PORT_OFFSET` always forces
 * `"offset"`, otherwise `BUNCARGO_PORT_MODE`, else the configured mode, else
 * `"offset"`.
 */
export function effectivePortMode(
	configured?: "offset" | "slab",
	env: NodeJS.ProcessEnv = process.env,
): "offset" | "slab" {
	if (portOffsetOverride(env) !== undefined) return "offset";
	return portModeOverride(env) ?? configured ?? "offset";
}

/** `BUNCARGO_TIMING=1` - print a per-phase breakdown of `dev` startup. */
export function isTimingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.BUNCARGO_TIMING === "1" || env.BUNCARGO_TIMING === "true";
}

/**
 * `BUNCARGO_DETACHED` - set by `dev --detach` on the run it starts in the
 * background, so the run registry can say no terminal is watching it: `1`
 * for a run with the idle limit, `keep` for `--detach --keep`.
 */
export type DetachedRunMode = "idle-limit" | "keep";

export const DETACHED_ENV = "BUNCARGO_DETACHED";

export function detachedRunMode(
	env: NodeJS.ProcessEnv = process.env,
): DetachedRunMode | undefined {
	if (env[DETACHED_ENV] === "1") return "idle-limit";
	if (env[DETACHED_ENV] === "keep") return "keep";
	return undefined;
}

/** The value of `BUNCARGO_DETACHED` for a run `dev --detach` starts. */
export function detachedRunEnv(mode: DetachedRunMode): string {
	return mode === "keep" ? "keep" : "1";
}

/**
 * `BUNCARGO_REEXEC` - set by a buncargo that handed over to the project's own
 * installed buncargo (`cli/version-guard.ts`), so that one never hands over
 * again. Holds the version that handed over.
 */
export const REEXEC_ENV = "BUNCARGO_REEXEC";

export function reexecedFrom(
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	return readTrimmed(env, REEXEC_ENV);
}

/**
 * `BUNCARGO_INSTALLING=1` - set on the `bun install` a buncargo runs for a
 * checkout whose `node_modules` is missing or stale (`cli/checkout-install.ts`),
 * so a buncargo that a postinstall script runs never starts a second one.
 */
export const INSTALLING_ENV = "BUNCARGO_INSTALLING";

export function isInstallingCheckout(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return env[INSTALLING_ENV] === "1";
}

/**
 * `BUNCARGO_SKIP_INSTALL=1` - start on the checkout's `node_modules` as it is
 * when its lockfile changed since the last install, instead of the
 * frozen-lockfile install the version guard would run first.
 */
export const SKIP_INSTALL_ENV = "BUNCARGO_SKIP_INSTALL";

export function skipsCheckoutInstall(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return env[SKIP_INSTALL_ENV] === "1";
}

/**
 * `BUNCARGO_FIREBASE_CONFIG` - set by `buncargo/firebase` on its app, never
 * read here: in a checkout under a hidden folder the emulators' command takes
 * `--config` from it, the config through a link to the project directory
 * that firebase-tools' watcher does not ignore (`firebase/watch-path.ts`).
 */
export const FIREBASE_CONFIG_PATH_ENV = "BUNCARGO_FIREBASE_CONFIG";

/**
 * `BUNCARGO_CONTAINER_RUNTIME` - pick the backend that runs the services.
 *
 * Returns the raw string: validating it against the known names here would
 * duplicate the check the resolver already has to make for the config value.
 */
export function containerRuntimeOverride(
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	return readTrimmed(env, "BUNCARGO_CONTAINER_RUNTIME");
}

/** `BUNCARGO_CONTAINER_BINARY` - use this runtime binary instead of the PATH lookup. */
export function containerBinaryOverride(
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	return readBinaryOverride(env, "BUNCARGO_CONTAINER_BINARY");
}

/**
 * How named hosts are served on this machine, from `BUNCARGO_HOSTS`.
 *
 * - `loopback` (unset): `https://*.localhost` through the root hosts daemon.
 * - `tailscale`: each app on its own HTTPS port of the machine's MagicDNS
 *   name, through Tailscale Serve. For a remote machine, where `*.localhost`
 *   resolves to the viewer's own computer.
 * - `off` (`0`, and always in CI): `http://localhost:port`.
 *
 * Any other value means `loopback`.
 */
export type HostsMode = "loopback" | "tailscale" | "off";

export function hostsMode(env: NodeJS.ProcessEnv = process.env): HostsMode {
	if (isCI(env)) return "off";
	const raw = readTrimmed(env, "BUNCARGO_HOSTS");
	if (raw === "0") return "off";
	if (raw === "tailscale") return "tailscale";
	return "loopback";
}

/** A profile may require the local daemon, but never overrides an explicit opt-out. */
export function profileHostsMode(required: boolean | undefined): HostsMode {
	const mode = hostsMode();
	return required && mode !== "off" ? "loopback" : mode;
}

/** A local HTTPS profile never advertises the machine's remote host. */
export function profileUrlHost(
	required: boolean | undefined,
): string | undefined {
	return required ? undefined : urlHostOverride();
}

/**
 * `BUNCARGO_URL_HOST` - the host in app URLs, for a machine people reach from
 * another one (a Tailscale name, say). Service URLs and health checks stay on
 * `localhost`: only processes on this machine use them.
 */
export function urlHostOverride(
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	return readTrimmed(env, "BUNCARGO_URL_HOST");
}

/**
 * `BUNCARGO_APP_NAME` - the app key in `dev.config.ts` buncargo started this
 * process as.
 */
export function appNameFromEnv(
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	return env.BUNCARGO_APP_NAME;
}

/**
 * `BUNCARGO_TAILNET_DIRECTORY=0` - do not list this machine's runs to
 * BuncargoBar on other machines of its tailnet.
 */
export function tailnetDirectoryEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return env.BUNCARGO_TAILNET_DIRECTORY !== "0";
}

/**
 * `BUNCARGO_TEMP_PARENTS=<dir>[<delimiter><dir>…]` - the folders `gc` looks
 * in for checkouts' temp folders, instead of the system's temp folders, and
 * where an integration makes them (the first; the second for a fallback).
 * The test preload points it at an empty folder of the run's, so a test's
 * `gc` never removes a real checkout's and its folders go with the run.
 */
export function tempParentsOverride(
	env: NodeJS.ProcessEnv = process.env,
): string[] | undefined {
	const raw = readTrimmed(env, "BUNCARGO_TEMP_PARENTS");
	return raw ? raw.split(delimiter).filter(Boolean) : undefined;
}

/**
 * `BUNCARGO_WATCHDOG_PARENT=<pid>:<identity>` - a process the watchdog exits
 * once it is gone. The test preload sets it, so a watchdog a test started ends
 * with the test run; a real watchdog outlives the run that started it.
 */
export function watchdogParent(
	env: NodeJS.ProcessEnv = process.env,
): { pid: number; identity?: string } | undefined {
	const raw = readTrimmed(env, "BUNCARGO_WATCHDOG_PARENT");
	if (!raw) return undefined;
	const [pidText = "", ...rest] = raw.split(":");
	const pid = Number(pidText);
	if (!Number.isInteger(pid) || pid <= 1) return undefined;
	const identity = rest.join(":");
	return { pid, identity: identity || undefined };
}

/** `BUNCARGO_LOCAL_IP` - the address `<app>Local` URLs use instead of the first network interface's. */
export function localIpOverride(
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	return readTrimmed(env, "BUNCARGO_LOCAL_IP");
}

/**
 * `BUNCARGO_PRUNE_DELETED_CHECKOUTS=1` - the sweep also removes the volumes of
 * a checkout whose directory is gone. For machines where worktrees come and go
 * by the hundred; off by default, because a volume is someone's database.
 */
export function pruneDeletedCheckoutVolumes(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return env.BUNCARGO_PRUNE_DELETED_CHECKOUTS === "1";
}

/**
 * `BUNCARGO_SYSTEMD_SCOPE=0` - start the watchdog, detached runs and the
 * sharing coordinator in the caller's cgroup, not a systemd scope of their own.
 */
export function systemdScopeEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return env.BUNCARGO_SYSTEMD_SCOPE !== "0";
}

/** `BUNCARGO_SYNC_HOSTS=0` - skip writing the managed `/etc/hosts` block. */
export function shouldSyncHostsFile(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return env.BUNCARGO_SYNC_HOSTS !== "0";
}

/** `BUNCARGO_MKCERT_PATH` - use this mkcert binary instead of downloading one. */
export function mkcertPathOverride(
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	return readBinaryOverride(env, "BUNCARGO_MKCERT_PATH");
}

/** `BUNCARGO_MKCERT_VERSION` - release tag for the bundled mkcert download. */
export function mkcertVersion(env: NodeJS.ProcessEnv = process.env): string {
	return readTrimmed(env, "BUNCARGO_MKCERT_VERSION") ?? "v1.4.4";
}

/** `BUNCARGO_INFISICAL_PATH` - use this infisical binary instead of the PATH lookup. */
export function infisicalPathOverride(
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	return readBinaryOverride(env, "BUNCARGO_INFISICAL_PATH");
}

/**
 * Whether the shell exports an Infisical token of its own (`INFISICAL_TOKEN`,
 * `INFISICAL_UNIVERSAL_AUTH_ACCESS_TOKEN`). buncargo's CLI call ignores it,
 * but the apps' own loaders use it, so a missing CLI session is no reason to
 * stop their run.
 */
export function infisicalExportedToken(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return Boolean(
		readTrimmed(env, "INFISICAL_TOKEN") ??
		readTrimmed(env, "INFISICAL_UNIVERSAL_AUTH_ACCESS_TOKEN"),
	);
}

/**
 * An Infisical universal-auth identity (`INFISICAL_CLIENT_ID` +
 * `INFISICAL_CLIENT_SECRET`), for commands that fetch secrets themselves
 * (apps, `exec`, migrations, the seed) where no CLI session exists, such as CI.
 */
export function infisicalMachineCredentials(
	env: NodeJS.ProcessEnv = process.env,
): { clientId: string; clientSecret: string } | undefined {
	const clientId = readTrimmed(env, "INFISICAL_CLIENT_ID");
	const clientSecret = readTrimmed(env, "INFISICAL_CLIENT_SECRET");
	return clientId && clientSecret ? { clientId, clientSecret } : undefined;
}

/**
 * The machine identity file hanzio also reads when the environment names no
 * identity: `INFISICAL_UNIVERSAL_AUTH_FILE`, else
 * `<home>/.infisical/universal-auth.json`. Undefined while
 * `INFISICAL_CLIENT_ID` or `INFISICAL_CLIENT_SECRET` is set, even alone.
 * `home` comes from the caller (`resolveUserHome`), which keeps this module
 * free of state-paths for the runtime entry point.
 */
export function infisicalUniversalAuthFile(
	env: NodeJS.ProcessEnv,
	home: string,
): string | undefined {
	const hasIdentityInEnv =
		readTrimmed(env, "INFISICAL_CLIENT_ID") ||
		readTrimmed(env, "INFISICAL_CLIENT_SECRET");
	if (hasIdentityInEnv) return undefined;

	return (
		readTrimmed(env, "INFISICAL_UNIVERSAL_AUTH_FILE") ??
		join(home, ".infisical", "universal-auth.json")
	);
}

/** `SECRETS_ENV` - Infisical environment slug, when the config does not name one. */
export function secretsEnvironment(
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	return readTrimmed(env, "SECRETS_ENV");
}

/** `BUNCARGO_CLOUDFLARED_PATH` - use this cloudflared binary instead of the cache. */
export function cloudflaredPathOverride(
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	return readBinaryOverride(env, "BUNCARGO_CLOUDFLARED_PATH");
}

/** `CLOUDFLARED_VERSION` - release tag for the bundled cloudflared download. */
export function cloudflaredVersion(
	env: NodeJS.ProcessEnv = process.env,
): string {
	return readTrimmed(env, "CLOUDFLARED_VERSION") ?? "2026.3.0";
}

/** `BUNCARGO_EXPOSE_TUNNEL_STAGGER_MS` - delay between starting exposed targets. */
export function exposeTunnelStaggerMs(
	env: NodeJS.ProcessEnv = process.env,
): number {
	return readInt(env, "BUNCARGO_EXPOSE_TUNNEL_STAGGER_MS", 900);
}

/** `BUNCARGO_QUICK_TUNNEL_MAX_ATTEMPTS` - retries after a transient tunnel error. */
export function quickTunnelMaxAttempts(
	env: NodeJS.ProcessEnv = process.env,
): number {
	return readInt(env, "BUNCARGO_QUICK_TUNNEL_MAX_ATTEMPTS", 5, 1);
}

/** `BUNCARGO_QUICK_TUNNEL_RETRY_BASE_MS` - backoff base; delay is `base × attempt`. */
export function quickTunnelRetryBaseMs(
	env: NodeJS.ProcessEnv = process.env,
): number {
	return readInt(env, "BUNCARGO_QUICK_TUNNEL_RETRY_BASE_MS", 2000);
}

/** `BUNCARGO_QUICK_TUNNEL_TIMEOUT_MS` - max wait for a public URL; `0` disables. */
export function quickTunnelUrlTimeoutMs(
	env: NodeJS.ProcessEnv = process.env,
): number {
	return readInt(env, "BUNCARGO_QUICK_TUNNEL_TIMEOUT_MS", 30_000);
}

/**
 * `BUNCARGO_TYPECHECK_CONCURRENCY` - override the default typecheck pool size.
 * Must be a positive integer when set.
 */
export function typecheckConcurrencyOverride(
	env: NodeJS.ProcessEnv = process.env,
): number | undefined {
	const raw = readTrimmed(env, "BUNCARGO_TYPECHECK_CONCURRENCY");
	if (raw === undefined) return undefined;
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isInteger(parsed) || parsed < 1 || String(parsed) !== raw) {
		throw new Error(
			`BUNCARGO_TYPECHECK_CONCURRENCY must be a positive integer, received "${raw}"`,
		);
	}
	return parsed;
}

/**
 * `BUNCARGO_CHECK_SLOTS` - how many heavy checks may run at once across every
 * checkout on the machine. Default 3; 0 turns the cap off.
 */
export function checkSlotCount(env: NodeJS.ProcessEnv = process.env): number {
	return readInt(env, "BUNCARGO_CHECK_SLOTS", 3);
}

/**
 * `BUNCARGO_WARM_SLOTS` - how many app route warm-ups may run at once across
 * checkouts on the machine, in their own pool (`~/.buncargo/warm-slots/`) so
 * warm-ups never contend with `tsc` or test check slots. Falls back to
 * `BUNCARGO_CHECK_SLOTS` (default 3); 0 turns the cap off.
 */
export function warmSlotCount(env: NodeJS.ProcessEnv = process.env): number {
	if (readTrimmed(env, "BUNCARGO_WARM_SLOTS") !== undefined) {
		return readInt(env, "BUNCARGO_WARM_SLOTS", 3);
	}
	return checkSlotCount(env);
}

/**
 * `BUNCARGO_CHECK_SLOT` - the slot lock file this process tree already holds.
 * Set by `withCheckSlot` for its children, so a nested check never waits on
 * the slot its own parent holds.
 */
export const CHECK_SLOT_ENV = "BUNCARGO_CHECK_SLOT";

export function heldCheckSlot(
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	return readTrimmed(env, CHECK_SLOT_ENV);
}

/** Sharing credentials are consumed by the coordinator, never frontend processes. */
export function connectTokens(env: NodeJS.ProcessEnv = process.env): string[] {
	const tokens = [
		...new Set(
			(env.BUNCARGO_CONNECT_TOKENS ?? "")
				.split(",")
				.map((t) => t.trim())
				.filter(Boolean),
		),
	];

	const hasMalformedToken = tokens.some(
		(t) => !/^bc_share_[a-f0-9]{64}$/.test(t),
	);
	if (tokens.length > 16 || hasMalformedToken) {
		throw new Error(
			"BUNCARGO_CONNECT_TOKENS must contain up to 16 comma-separated connection tokens.",
		);
	}

	return tokens;
}

export function connectName(
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	const name = env.BUNCARGO_CONNECT_NAME?.trim();
	if (!name) return undefined;

	const hasControlCharacter = [...name].some(
		(c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127,
	);
	if (name.length > 80 || hasControlCharacter) {
		throw new Error(
			"BUNCARGO_CONNECT_NAME must be at most 80 characters without control characters.",
		);
	}

	return name;
}

export function connectOrigin(env: NodeJS.ProcessEnv = process.env): string {
	const url = new URL(env.BUNCARGO_CONNECT_URL ?? CONNECT_ORIGIN);

	const isLoopbackHttp =
		url.protocol === "http:" &&
		["localhost", "127.0.0.1"].includes(url.hostname);
	const isAllowedProtocol = url.protocol === "https:" || isLoopbackHttp;
	const isBareOrigin =
		!url.username &&
		!url.password &&
		!url.search &&
		!url.hash &&
		url.pathname === "/";
	if (!isAllowedProtocol || !isBareOrigin) {
		throw new Error("BUNCARGO_CONNECT_URL must be an HTTPS origin.");
	}

	return url.origin;
}

/** Named here so `child-env.ts` can withhold it without reading `BUNCARGO_*` itself. */
export const CONNECT_TOKENS_ENV = "BUNCARGO_CONNECT_TOKENS";

/**
 * `BUNCARGO_LINK_<PROJECT_PREFIX>` - pin a sibling project's live run lookup
 * (`lookupRunningApp` / `lookupRunningService`) to a specific branch, worktree
 * name, `projectName`, or checkout path.
 */
export function siblingRunOverride(
	projectPrefix: string,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	const stem = projectPrefix.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
	return readTrimmed(env, `BUNCARGO_LINK_${stem}`);
}
