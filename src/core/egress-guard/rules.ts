/** Pure policy decisions for the built-in local egress guard proxy. */

import type {
	EgressGuardOption,
	ResolvedEgressGuardConfig,
	TaskConfig,
} from "../../types";

/** Merge base `egressGuard` with an optional active profile override. */
export function resolveEgressGuard(
	base: EgressGuardOption | undefined,
	override: EgressGuardOption | undefined,
): ResolvedEgressGuardConfig | undefined {
	if (override === false) return undefined;
	if (typeof override === "object" && override.enabled === false) {
		return undefined;
	}

	const baseObj = typeof base === "object" ? base : undefined;
	const baseEnabled =
		base === true || (baseObj !== undefined && baseObj.enabled !== false);
	if (override === undefined && !baseEnabled) return undefined;

	// `true` turns the base guard on as it is; an object overrides field by field.
	const overrideObj = typeof override === "object" ? override : undefined;
	const apps = overrideObj?.apps ?? baseObj?.apps;
	return {
		enabled: true,
		allow: [...(overrideObj?.allow ?? baseObj?.allow ?? [])],
		allowHostsOf: [
			...(overrideObj?.allowHostsOf ?? baseObj?.allowHostsOf ?? []),
		],
		mode: overrideObj?.mode ?? baseObj?.mode ?? "block",
		...(apps ? { apps: [...apps] } : {}),
	};
}

/**
 * Keys of a client whose own connections the guard's proxy variables never
 * reach. Only names that mean a remote service, not a URL that may be a local
 * container's.
 */
const UNPROXIED_ELASTIC_KEYS = ["ELASTIC_CLOUD_ID", "ELASTICSEARCH_CLOUD_ID"];

/** What one run says about its guarded processes' final environments. */
export interface GuardedEnvLedger {
	/** The `allowHostsOf` hosts `process`'s final `env` (secrets included) lets through. */
	learn(
		process: string,
		env: Readonly<Record<string, string | undefined>>,
	): string[];
	/**
	 * Startup is done: warn for each `allowHostsOf` key no process so far
	 * resolved. Not before: a key only one app holds is no problem for the rest.
	 */
	settle(): void;
}

export function createGuardedEnvLedger(
	keys: readonly string[],
	say: (line: string) => void,
): GuardedEnvLedger {
	const resolved = new Set<string>();
	// The processes that left each key unresolved, in the order they came.
	const missingIn = new Map<string, Set<string>>();
	const warned = new Set<string>();
	let settled = false;

	const warnUnresolved = () => {
		for (const [key, processes] of missingIn) {
			if (resolved.has(key) || warned.has(key)) continue;
			warned.add(key);
			say(
				`egressGuard.allowHostsOf: no guarded process has a URL in ${key} (${[...processes].join(", ")}), so no host is let through for it. Add ${key} to the secrets or env of the app or task that calls that host.`,
			);
		}
	};

	const unproxiedSaid = new Set<string>();

	return {
		learn(process, env) {
			for (const key of UNPROXIED_ELASTIC_KEYS) {
				if (!env[key] || unproxiedSaid.has(key)) continue;
				unproxiedSaid.add(key);
				say(
					`egressGuard: ${process} has ${key}, the key of Elastic Cloud's client (@elastic/transport, its own undici Pool). That client opens its own connections, which the guard never sees: keep the key out of guarded runs (an Infisical scope's exclude).`,
				);
			}

			const hosts: string[] = [];
			for (const key of keys) {
				const host = urlHostname(env[key]);
				if (host) {
					hosts.push(host);
					resolved.add(key);
				} else {
					const processes = missingIn.get(key) ?? new Set();
					missingIn.set(key, processes.add(process));
				}
			}
			if (settled) warnUnresolved();
			return hosts;
		},
		settle() {
			settled = true;
			warnUnresolved();
		},
	};
}

/** A URL's exact hostname; never a pattern (`https://*.com` names no host). */
function urlHostname(value: string | undefined): string | undefined {
	if (!value) return undefined;
	try {
		const host = normalizeHost(new URL(value.trim()).hostname);
		return host && !host.includes("*") ? host : undefined;
	} catch {
		return undefined;
	}
}

/** Normalize a hostname from a URL or `CONNECT` target (lowercase, unbracketed). */
export function normalizeHost(raw: string): string {
	const trimmed = raw.trim().toLowerCase();
	if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
		return trimmed.slice(1, -1);
	}
	return trimmed.replace(/\.$/, "");
}

/** Parse a strict dotted-quad IPv4 literal into its four octets. */
function parseIpv4(host: string): number[] | undefined {
	if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return undefined;
	const octets = host.split(".").map(Number);
	return octets.every((octet) => octet <= 255) ? octets : undefined;
}

/** Whether `host` is an IPv4 loopback (`127.0.0.0/8`), RFC1918, or non-IMDS link-local address. */
function isPrivateIpv4(host: string): boolean {
	const octets = parseIpv4(host);
	if (!octets) return false;
	const [a, b, c, d] = octets;
	// Cloud metadata service (GCP/AWS/Azure IMDS) is never treated as local/private.
	if (a === 169 && b === 254 && c === 169 && d === 254) return false;
	return (
		a === 127 ||
		a === 10 ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		(a === 169 && b === 254)
	);
}

/** Whether `host` targets the local machine (always bypassed/permitted). */
export function isLoopbackHost(rawHost: string): boolean {
	const host = normalizeHost(rawHost);
	return (
		host === "localhost" ||
		host === "::1" ||
		host === "0.0.0.0" ||
		host.endsWith(".localhost") ||
		parseIpv4(host)?.[0] === 127
	);
}

/** Whether `host` targets loopback or an RFC1918 / link-local / ULA private IP. */
function isPrivateOrLoopbackHost(host: string): boolean {
	if (isLoopbackHost(host) || isPrivateIpv4(host)) return true;
	// Require `:` so domain names starting with `fc`/`fd` (e.g. `fcm.googleapis.com`)
	// are never mistaken for IPv6 ULA literals.
	if (!host.includes(":")) return false;
	return /^f[cd][0-9a-f]{2}:|^fe[89ab][0-9a-f]:/.test(host);
}

interface CompiledAllowRule {
	readonly host: string;
	readonly wildcard: boolean;
	readonly port?: number;
}

/**
 * Pre-parse `allow` entries (`host`, `host:port`, `*.host`, `*.host:port`)
 * into the check the egress proxy runs per request. Private and loopback
 * hosts are always permitted.
 */
export function compileAllowRules(
	allow: readonly string[],
): (rawHost: string, port: number) => boolean {
	const rules: CompiledAllowRule[] = [];
	for (const rawRule of allow) {
		const trimmed = rawRule.trim().toLowerCase();
		if (!trimmed) continue;

		// Split an optional trailing `:port` (ignoring unbracketed IPv6 and bracketed IPv6 without port).
		let ruleHostPart = trimmed;
		let rulePort: number | undefined;
		const lastColon = trimmed.lastIndexOf(":");
		if (
			lastColon > 0 &&
			!trimmed.endsWith("]") &&
			(trimmed.startsWith("[") || trimmed.indexOf(":") === lastColon) &&
			/^\d+$/.test(trimmed.slice(lastColon + 1))
		) {
			ruleHostPart = trimmed.slice(0, lastColon);
			rulePort = Number.parseInt(trimmed.slice(lastColon + 1), 10);
		}

		const wildcard = ruleHostPart.startsWith("*.");
		const host = normalizeHost(wildcard ? ruleHostPart.slice(2) : ruleHostPart);
		if (host) rules.push({ host, wildcard, port: rulePort });
	}

	return (rawHost, port) => {
		const host = normalizeHost(rawHost);
		if (!host) return false;
		if (isPrivateOrLoopbackHost(host)) return true;

		return rules.some((rule) => {
			if (rule.port !== undefined && port !== rule.port) return false;
			if (host === rule.host) return true;
			return rule.wildcard && host.endsWith(`.${rule.host}`);
		});
	};
}

/** Default loopback entries bypassed from the egress proxy. */
const DEFAULT_NO_PROXY = ["localhost", "127.0.0.1", "::1", ".localhost"];

/**
 * Build a deduplicated `NO_PROXY` list covering loopback, `.localhost` named
 * hosts, and any extra hostnames or TLDs (such as custom `options.hosts.tld`
 * and this machine's `localIp`).
 */
export function buildNoProxyList(extra: readonly string[]): string {
	const entries = new Set<string>(DEFAULT_NO_PROXY);
	for (const item of extra) {
		const trimmed = item.trim().toLowerCase();
		if (trimmed) entries.add(trimmed);
	}
	return [...entries].join(",");
}

/**
 * What a guarded process gets: the proxy variables, and the off switches of
 * update checks. `update-notifier` records only a check that got an answer, so
 * behind the guard it would ask, and be logged, on every start.
 */
export function egressGuardEnv(
	proxyUrl: string,
	noProxy: string,
): Record<string, string> {
	return {
		HTTP_PROXY: proxyUrl,
		HTTPS_PROXY: proxyUrl,
		http_proxy: proxyUrl,
		https_proxy: proxyUrl,
		grpc_proxy: proxyUrl,
		NO_PROXY: noProxy,
		no_proxy: noProxy,
		NODE_USE_ENV_PROXY: "1",
		npm_config_update_notifier: "false",
		NO_UPDATE_NOTIFIER: "1",
	};
}

/** Every variable {@link egressGuardEnv} sets, for a process opting out of an app's guard. */
export const EGRESS_GUARD_ENV_KEYS = Object.keys(egressGuardEnv("", ""));

/** Whether `appName` receives egress-guard proxy env vars. */
export function guardsApp(
	guard: ResolvedEgressGuardConfig,
	appName: string,
): boolean {
	return guard.apps === undefined || guard.apps.includes(appName);
}

/**
 * Whether a task runs behind the guard: its own `egressGuard` when set, else
 * the guard of the app whose env it borrows (`app`). A task with neither runs
 * unguarded, like a hook.
 */
export function guardsTask(
	guard: ResolvedEgressGuardConfig | undefined,
	task: Pick<TaskConfig, "app" | "egressGuard">,
): boolean {
	if (!guard) return false;
	if (task.egressGuard !== undefined) return task.egressGuard;
	return task.app !== undefined && guardsApp(guard, task.app);
}

/**
 * Whether a Node.js version natively honors `NODE_USE_ENV_PROXY=1` in both
 * `http`/`https` and `fetch` (22.21+, 24.5+, 25+).
 */
export function supportsNodeEnvProxy(version: string): boolean {
	return Bun.semver.satisfies(version, "^22.21.0 || ^24.5.0 || >=25.0.0");
}

/** Turns off the `UNDICI-EHPA` warning `NODE_USE_ENV_PROXY` makes Node print in each process. */
export const ENV_PROXY_WARNING_OFF = "--disable-warning=UNDICI-EHPA";

/**
 * Whether a Node.js version takes `--disable-warning` in `NODE_OPTIONS`
 * (20.11+, 21.3+, 22+): an older one refuses to start on a flag it does not know.
 */
export function supportsDisableWarning(version: string): boolean {
	return Bun.semver.satisfies(version, "^20.11.0 || >=21.3.0");
}

/**
 * `nodeOptions` with the `UNDICI-EHPA` warning turned off, once: a restart,
 * a nested run or `exec` inside a guarded app finds it there already.
 */
export function withEnvProxyWarningOff(
	nodeOptions: string | undefined,
): string {
	const current = nodeOptions?.trim() ?? "";
	if (current.split(/\s+/).includes(ENV_PROXY_WARNING_OFF)) return current;
	return current
		? `${current} ${ENV_PROXY_WARNING_OFF}`
		: ENV_PROXY_WARNING_OFF;
}

/**
 * Calls every start makes that the guard blocks and that cost nothing when
 * blocked, by host: what they are. `registry.npmjs.org` and
 * `oauth2.googleapis.com` are hosts something else may need, so their line
 * names what that would take; neither caller has an off switch.
 */
const HARMLESS_EGRESS: ReadonlyArray<{
	readonly hosts: readonly string[];
	readonly what: string;
}> = [
	{
		hosts: ["metadata.google.internal", "169.254.169.254"],
		what: "a probe for a cloud metadata server (Google's auth library looking for GCE credentials)",
	},
	{
		hosts: ["firebase-public.firebaseio.com"],
		what: "the Firebase CLI's message of the day",
	},
	{
		hosts: ["registry.npmjs.org"],
		what: 'Next.js\'s check for a newer version at `next dev` start; a package download (npx) would need "registry.npmjs.org" in egressGuard.allow',
	},
	{
		hosts: ["oauth2.googleapis.com"],
		what: "Google's auth library refreshing a login it found on this machine (gcloud's application default credentials, which the Firebase CLI tries on every start); an app that calls Google APIs would need \"oauth2.googleapis.com\" in egressGuard.allow",
	},
];

/** What a blocked call to `host` is when it is a known harmless one, else `undefined`. */
export function harmlessEgress(rawHost: string): string | undefined {
	const host = normalizeHost(rawHost);
	return HARMLESS_EGRESS.find((entry) => entry.hosts.includes(host))?.what;
}
