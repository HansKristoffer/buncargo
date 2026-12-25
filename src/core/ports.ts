import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type {
	AppConfig,
	ComputedUrls,
	ResolvedService,
	ServiceConfig,
} from "../types";
import { readPackageJson } from "./package-manager";
import { sha256Hex } from "./sha256";

/** Every port an app holds: its own, then its `extraPorts` (an emulator suite's). */
export function appPorts(app: {
	port?: number;
	extraPorts?: readonly number[];
}): number[] {
	return [
		...(app.port === undefined ? [] : [app.port]),
		...(app.extraPorts ?? []),
	];
}

/**
 * Ports and URLs under an unknown set of names. `ComputedPorts` and
 * `ComputedUrls` have no index signature, which makes `ports.typo` an error and
 * keeps them out of helpers that work over any key: the casts below are the only
 * crossings.
 */
export type PortMap = Record<string, number>;
export type UrlMap = Record<string, string>;

/** The result aliases `ports`: a helper that mutates it mutates the caller's record. */
export function toPortMap<T extends Record<keyof T, number>>(
	ports: T,
): PortMap {
	return ports as PortMap;
}

export function toUrlMap<T extends Record<keyof T, string>>(urls: T): UrlMap {
	return urls as UrlMap;
}

export function asComputedUrls<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
>(urls: UrlMap): ComputedUrls<TServices, TApps> {
	return urls as ComputedUrls<TServices, TApps>;
}

/**
 * The nearest repository/monorepo root above `startDir`, or `startDir` itself.
 *
 * Prefers a `package.json` with `workspaces`, then a directory containing
 * `dev.config.ts` / `dev.config.js` (so rootless multi-package repos resolve
 * from subdirectories even when a package has its own `pnpm-workspace.yaml`),
 * then `pnpm-workspace.yaml`, then `.git` (so single-package repos running
 * with an external config resolve to the repository root from any subdirectory).
 */
export function findMonorepoRoot(startDir?: string): string {
	const initial = resolve(startDir ?? process.cwd());
	let dir = initial;
	let configDir: string | undefined;
	let pnpmDir: string | undefined;
	let gitDir: string | undefined;
	for (;;) {
		if (readPackageJson(dir)?.workspaces) return dir;
		if (
			configDir === undefined &&
			(existsSync(resolve(dir, "dev.config.ts")) ||
				existsSync(resolve(dir, "dev.config.js")))
		) {
			configDir = dir;
		}
		if (
			pnpmDir === undefined &&
			existsSync(resolve(dir, "pnpm-workspace.yaml"))
		) {
			pnpmDir = dir;
		}
		if (gitDir === undefined && existsSync(resolve(dir, ".git"))) {
			gitDir = dir;
		}
		const parent = dirname(dir);
		if (parent === dir) return configDir ?? pnpmDir ?? gitDir ?? initial;
		dir = parent;
	}
}

/** The name under `.git/worktrees`, or null outside a worktree. */
export function getWorktreeName(root?: string): string | null {
	const monorepoRoot = root ?? findMonorepoRoot();
	const gitPath = resolve(monorepoRoot, ".git");
	try {
		if (!existsSync(gitPath) || !statSync(gitPath).isFile()) return null;
		const content = readFileSync(gitPath, "utf-8").trim();
		const match = content.match(/^gitdir:\s*(.+)$/);
		if (!match?.[1]) return null;
		return basename(match[1]);
	} catch {
		return null;
	}
}

/**
 * The Git worktree a root sits below, when the root is not its top level.
 *
 * Only for an error to say why two checkouts share a name: {@link getWorktreeName}
 * ignores the enclosing worktree, and cannot start using it without renaming
 * every such checkout's existing stack and volume.
 */
export function enclosingWorktreeName(root: string): string | null {
	if (existsSync(resolve(root, ".git"))) return null;
	let dir = dirname(resolve(root));
	for (;;) {
		if (existsSync(resolve(dir, ".git"))) return getWorktreeName(dir);
		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/** Whether the checkout at `root` is a Git worktree. */
export function isWorktree(root?: string): boolean {
	return getWorktreeName(root) !== null;
}

/** The worktree's name made safe for a `projectPrefix`, or null outside a worktree. */
export function getWorktreeProjectSuffix(root?: string): string | null {
	const worktreeName = getWorktreeName(root);
	return worktreeName ? worktreeProjectSuffix(worktreeName) : null;
}

/** A worktree name as it appears in a project name. */
export function worktreeProjectSuffix(worktreeName: string): string {
	const segment = directorySegment(worktreeName)
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "");
	return segment || "worktree";
}

export function getProjectName(
	prefix: string,
	suffix?: string,
	root?: string,
): string {
	const baseName = `${prefix}-${directorySegment(basename(root ?? findMonorepoRoot()))}`;
	return suffix ? `${baseName}-${suffix}` : baseName;
}

/** A directory name as it appears in a project name. */
function directorySegment(name: string): string {
	return name.toLowerCase().replace(/[^a-z0-9-]/g, "-");
}

/** The longest project id the Supabase CLI keeps; it cuts anything longer. */
const EXTERNAL_STACK_NAME_MAX = 40;

/**
 * The project name an integration's stack runs under: ours when it fits, so its
 * containers' ports read as this run's. A CLI that silently cuts a longer one
 * would label its containers with a name we never compare against.
 */
export function externalStackProjectName(projectName: string): string {
	if (projectName.length <= EXTERNAL_STACK_NAME_MAX) return projectName;
	const hash = sha256Hex(projectName).slice(0, 8);
	return `${projectName.slice(0, EXTERNAL_STACK_NAME_MAX - 9)}-${hash}`;
}

export interface DevIdentityOptions {
	projectPrefix: string;
	suffix?: string;
	root?: string;
	worktreeIsolation?: boolean;
}

export interface DevIdentity {
	worktree: boolean;
	worktreeSuffix: string | null;
	projectSuffix?: string;
	projectName: string;
}

/** The suffix `buncargo ci` runs its own stack under. */
export const CI_PROJECT_SUFFIX = "ci";

/** A project name from its parts; the one place the order is decided. */
function identityProjectName(
	projectPrefix: string,
	root: string,
	suffix: string | undefined,
	worktreeSuffix: string | null,
) {
	// The directory name is already in the project name, and a worktree's
	// directory is normally named after it: only a worktree whose directory
	// says something else still needs its name added.
	const nameSuffix =
		worktreeSuffix && worktreeSuffix !== directorySegment(basename(root))
			? worktreeSuffix
			: null;
	const projectSuffix =
		[suffix, nameSuffix].filter(Boolean).join("-") || undefined;
	return {
		projectSuffix,
		projectName: getProjectName(projectPrefix, projectSuffix, root),
	};
}

export function computeDevIdentity(options: DevIdentityOptions): DevIdentity {
	const {
		projectPrefix,
		suffix,
		root: providedRoot,
		worktreeIsolation = true,
	} = options;
	const root = providedRoot ?? findMonorepoRoot();
	const worktreeName = getWorktreeName(root);
	const worktree = worktreeName !== null;
	const worktreeSuffix =
		worktreeName !== null && worktreeIsolation
			? worktreeProjectSuffix(worktreeName)
			: null;
	return {
		worktree,
		worktreeSuffix,
		...identityProjectName(projectPrefix, root, suffix, worktreeSuffix),
	};
}

export interface CheckoutProjectNamesOptions {
	projectPrefix: string;
	/** The checkout's root. Default: the monorepo root above the working directory. */
	root?: string;
	/**
	 * The checkout's Git worktree name (the directory under `.git/worktrees`),
	 * or null for the main checkout. Read from the root's `.git` when left
	 * out; pass it for a worktree whose directory is already gone.
	 */
	worktree?: string | null;
	/** `options.worktreeIsolation` from the config. Default: true. */
	worktreeIsolation?: boolean;
}

/** The Compose project names a checkout's stacks run under. */
export interface CheckoutProjectNames {
	/** `buncargo dev`, `dev.start()` and every command that reuses them. */
	dev: string;
	/**
	 * The stack `buncargo ci` ran under before each run got its own
	 * (`<ci>-<id>[-<runner>]`, on tmpfs), which a checkout may still hold.
	 */
	ci: string;
}

/**
 * The project names buncargo gives a checkout's stacks, for tools that find
 * or clean up a checkout's containers and volumes without loading its config.
 */
export function checkoutProjectNames(
	options: CheckoutProjectNamesOptions,
): CheckoutProjectNames {
	const root = options.root ?? findMonorepoRoot();
	const worktree =
		options.worktree === undefined ? getWorktreeName(root) : options.worktree;
	const worktreeSuffix =
		worktree !== null && options.worktreeIsolation !== false
			? worktreeProjectSuffix(worktree)
			: null;
	const name = (suffix?: string) =>
		identityProjectName(options.projectPrefix, root, suffix, worktreeSuffix)
			.projectName;
	return { dev: name(), ci: name(CI_PROJECT_SUFFIX) };
}

/**
 * The environment variable stem for a service or app key: `my-db` becomes
 * `MY_DB`, so `MY_DB_PORT` and `MY_DB_URL`. A hyphen is no part of a name
 * Compose or a shell can read, and `${MY-DB_PORT:-5432}` reads to Compose as
 * the variable `MY` with a default. Validation rejects two keys with one stem.
 */
export function envName(key: string): string {
	return key.toUpperCase().replaceAll("-", "_");
}

/**
 * Where a client dials an app that listens on `host` (`apps.<name>.host`), as
 * a URL authority: the address itself when it is one, bracketed for IPv6, so
 * `localhost` never resolves to a family the app did not bind. Undefined for
 * a wildcard bind (or none), which every loopback address reaches.
 */
export function appDialAuthority(host: string | undefined): string | undefined {
	if (!host || host === "0.0.0.0" || host === "::" || host === "localhost") {
		return undefined;
	}
	return host.includes(":") ? `[${host}]` : host;
}

/**
 * Whether an app bound to `host` answers on this machine only: `localhost`,
 * an IPv4 loopback address (`127.0.0.0/8`) or `::1`. Read from the declared
 * `host`, never probed, so it costs startup nothing.
 */
export function isLoopbackBind(host: string | undefined): boolean {
	if (!host) return false;
	const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
	return (
		bare === "localhost" ||
		bare === "::1" ||
		/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare)
	);
}

/**
 * The authority a client on another machine dials for an app bound to
 * `host`: `localIp` for a wildcard bind (or none), the address itself for one
 * bound to a network address, and undefined for a loopback bind, which no
 * other machine reaches.
 */
export function appNetworkAuthority(
	host: string | undefined,
	localIp: string,
): string | undefined {
	if (isLoopbackBind(host)) return undefined;
	return appDialAuthority(host) ?? localIp;
}

/** Every service's URL on `localhost`, with `localIp` for those that name it. */
function serviceUrls(
	services: Readonly<Record<string, ResolvedService>>,
	ports: PortMap,
	localIp: string,
): UrlMap {
	const urls: UrlMap = {};
	for (const [name, service] of Object.entries(services)) {
		const port = ports[name];
		if (port === undefined || service.port === undefined) continue;
		const secondaryPort = ports[`${name}Secondary`];
		urls[name] = service.url({
			port,
			secondaryPort,
			host: "localhost",
			localIp,
		});
	}
	return urls;
}

/**
 * The localhost and local-IP URLs of all services and apps, before any
 * named-host rewrite (`applyHostPlanToUrls`).
 */
export function computeUrls(
	services: Readonly<Record<string, ResolvedService>>,
	apps: Readonly<Record<string, { port?: number; host?: string }>>,
	ports: PortMap,
	localIp: string,
	/** Host for app URLs (`BUNCARGO_URL_HOST`); services always use `localhost`. */
	appHost?: string,
): UrlMap {
	const urls = serviceUrls(services, ports, localIp);
	const host = "localhost";

	for (const [name, app] of Object.entries(apps)) {
		const port = ports[name];
		if (port === undefined || app.port === undefined) continue;
		// An app bound to one address is reached there, whatever the URL host:
		// a loopback-bound app refuses `BUNCARGO_URL_HOST` and the LAN address.
		const bound =
			appDialAuthority(app.host) ??
			(isLoopbackBind(app.host) ? host : undefined);
		urls[name] = `http://${bound ?? appHost ?? host}:${port}`;
		// The LAN address, for phones; loopback when nothing else answers.
		const network = appNetworkAuthority(app.host, localIp);
		urls[`${name}Local`] = `http://${network ?? bound}:${port}`;
	}

	return urls;
}

/**
 * The loopback subset of {@link computeUrls}, without the `<app>Local` LAN
 * aliases. `applyHostPlanToUrls` overwrites the main map in place, and a consumer
 * that does not trust the local CA needs what it overwrote.
 */
export function computeLoopbackUrls(
	services: Readonly<Record<string, ResolvedService>>,
	apps: Readonly<Record<string, { port?: number; host?: string }>>,
	ports: PortMap,
): UrlMap {
	const loopback = serviceUrls(services, ports, "127.0.0.1");

	for (const [name, app] of Object.entries(apps)) {
		const port = ports[name];
		if (port === undefined || app.port === undefined) continue;
		const bound = appDialAuthority(app.host);
		loopback[name] = `http://${bound ?? "localhost"}:${port}`;
	}

	return loopback;
}
