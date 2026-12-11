import type {
	AppOverlayConfig,
	HostsOptionsLike,
	NamedHost,
	ResolvedService,
} from "../../types";
import { normalizeAppOverlays } from "./overlay";

const RESERVED_HOST_LABELS = new Set([
	"dev",
	"typecheck",
	"prisma",
	"env",
	"ls",
	"status",
	"doctor",
	"help",
	"version",
	"hosts",
	"localhost",
]);

export const DEFAULT_HTTP_SERVICE_NAMES = new Set(["mailpit", "typesense"]);

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_HOSTNAME = 253;

interface ResolvedHostsOptions {
	tld: string;
	primaryApp?: string;
	services: readonly string[] | true;
}

/**
 * Whether `hostname` is a DNS name: dot-separated DNS labels, 253 characters
 * at most. What the daemon checks before a route reaches `/etc/hosts`, where a
 * newline in a name would be lines of its own.
 */
export function isDnsHostname(hostname: string): boolean {
	return (
		hostname.length <= MAX_HOSTNAME &&
		hostname.split(".").every((label) => DNS_LABEL.test(label))
	);
}

export function isHostsPlatformSupported(
	platform: NodeJS.Platform = process.platform,
): boolean {
	return platform === "darwin" || platform === "linux";
}

export function sanitizeDnsLabel(value: string): string {
	const sanitized = value
		.toLowerCase()
		.replace(/[^a-z0-9-]/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 63)
		.replace(/-+$/g, "");

	if (!sanitized || !DNS_LABEL.test(sanitized)) {
		throw new Error(
			`"${value}" is not a valid DNS label. Use lowercase letters, digits, and interior hyphens (max 63).`,
		);
	}

	if (RESERVED_HOST_LABELS.has(sanitized)) {
		throw new Error(
			`"${sanitized}" is reserved and cannot be used as a hostname label.`,
		);
	}

	return sanitized;
}

export function sanitizeTld(tld: string): string {
	const normalized = tld.toLowerCase().replace(/\.$/, "");
	if (!normalized) {
		throw new Error("hosts.tld must be a non-empty DNS name");
	}

	const labels = normalized.split(".");
	for (const label of labels) {
		if (!DNS_LABEL.test(label)) {
			throw new Error(
				`hosts.tld "${tld}" is not a valid DNS name. Each label must be lowercase letters, digits, and interior hyphens.`,
			);
		}
	}

	if (normalized.length > MAX_HOSTNAME) {
		throw new Error(`hosts.tld "${tld}" exceeds the 253-character DNS limit.`);
	}

	return normalized;
}

function resolveHostsOptions(
	hosts: boolean | HostsOptionsLike | undefined,
	/** `options.primaryApp`: its hostname is the bare one. */
	primaryApp?: string,
): ResolvedHostsOptions | null {
	if (!hosts) return null;

	const options = hosts === true ? {} : hosts;
	return {
		tld: sanitizeTld(options.tld ?? "localhost"),
		primaryApp,
		services: options.services ?? [...DEFAULT_HTTP_SERVICE_NAMES],
	};
}

/** A page a browser can open, so it may get a named host. */
export function isHttpService(service: ResolvedService): boolean {
	return service.port !== undefined && service.browsable;
}

/**
 * Warnings for services explicitly named in `options.hosts.services` that
 * cannot receive a named host (no published port or not browsable/HTTP).
 */
export function nonBrowsableHostServiceWarnings(
	services: Readonly<Record<string, ResolvedService>>,
	hosts: boolean | HostsOptionsLike | undefined,
): string[] {
	if (!hosts || typeof hosts !== "object" || !Array.isArray(hosts.services)) {
		return [];
	}

	const warnings: string[] = [];
	for (const name of hosts.services) {
		const service = services[name];
		if (!service || isHttpService(service)) continue;
		if (service.port === undefined) {
			warnings.push(
				`options.hosts.services includes "${name}", which has no published port and cannot get a named host.`,
			);
		} else {
			warnings.push(
				`options.hosts.services includes "${name}", which is not marked as a browsable HTTP service and will not get a named host. Set \`exposeProtocol: "http"\` or \`browsable: true\` on services.${name} if it serves HTTP.`,
			);
		}
	}
	return warnings;
}

function selectNamedServiceKeys(
	services: Readonly<Record<string, ResolvedService>>,
	selection: readonly string[] | true,
): string[] {
	if (selection === true) {
		return Object.entries(services)
			.filter(([, service]) => isHttpService(service))
			.map(([name]) => name);
	}

	return selection.filter((name) => services[name] !== undefined);
}

function joinHostname(labels: string[]): string {
	const hostname = labels.join(".");
	if (hostname.length > MAX_HOSTNAME) {
		throw new Error(
			`Hostname "${hostname}" exceeds the 253-character DNS limit.`,
		);
	}

	return hostname;
}

export function planNamedHosts(input: {
	projectPrefix: string;
	worktreeSuffix?: string | null;
	root?: string;
	apps: Readonly<
		Record<
			string,
			{
				port?: number;
				overlay?: AppOverlayConfig | readonly AppOverlayConfig[];
			}
		>
	>;
	services: Readonly<Record<string, ResolvedService>>;
	ports: Record<string, number>;
	hosts: boolean | HostsOptionsLike;
	primaryApp?: string;
}): NamedHost[] {
	const options = resolveHostsOptions(input.hosts, input.primaryApp);
	if (!options) return [];

	const projectLabel = sanitizeDnsLabel(input.projectPrefix);
	const worktreeLabel = input.worktreeSuffix
		? sanitizeDnsLabel(input.worktreeSuffix)
		: null;
	const tldLabels = options.tld.split(".");
	const plan: NamedHost[] = [];

	// The worktree's hostname is the base one with its label in front.
	const namedHost = (
		kind: NamedHost["kind"],
		name: string,
		baseLabels: string[],
		targetPort: number,
		overlay?: readonly AppOverlayConfig[],
	): NamedHost => ({
		kind,
		name,
		hostname: joinHostname([
			...(worktreeLabel ? [worktreeLabel] : []),
			...baseLabels,
		]),
		baseHostname: joinHostname(baseLabels),
		targetPort,
		...(overlay?.length ? { overlay } : {}),
	});

	for (const [name, app] of Object.entries(input.apps)) {
		const port = input.ports[name];
		if (port === undefined) continue;

		const appLabel =
			options.primaryApp === name ? undefined : sanitizeDnsLabel(name);
		const baseLabels = [
			...(appLabel ? [appLabel] : []),
			projectLabel,
			...tldLabels,
		];
		const overlay = normalizeAppOverlays(app.overlay, input.root);
		plan.push(namedHost("app", name, baseLabels, port, overlay));
	}

	for (const name of selectNamedServiceKeys(input.services, options.services)) {
		const port = input.ports[name];
		if (port === undefined) continue;
		const service = input.services[name];
		if (!service || !isHttpService(service)) continue;

		const baseLabels = [sanitizeDnsLabel(name), projectLabel, ...tldLabels];
		plan.push(namedHost("service", name, baseLabels, port));
	}

	return plan;
}

export function applyHostPlanToUrls(
	urls: Record<string, string>,
	plan: NamedHost[],
): void {
	for (const entry of plan) {
		urls[entry.name] = `https://${entry.hostname}`;
	}
}

/**
 * The names a certificate should carry to serve `plan` and every sibling
 * worktree of the same project.
 *
 * A worktree adds a label in front (`fix-ui.api.myapp.localhost`), so without
 * wildcards each new checkout would force a remint. That is the expensive
 * event: minting rebinds the daemon's listener, which drops every proxied
 * websocket on the machine, including other projects' HMR sockets.
 *
 * A wildcard covers exactly one label, so both directions are needed: `*.<h>`
 * for a worktree of this hostname, and one per ancestor for a worktree of a
 * sibling. The chain stops above the TLD. `*.localhost` is both far too broad
 * and rejected by browsers, and it would let any project serve any other
 * project's name.
 */
export function certificateHostnames(plan: NamedHost[], tld: string): string[] {
	const tldLabels = sanitizeTld(tld).split(".").length;
	const names = new Set<string>();

	for (const entry of plan) {
		// From the *base* name, never the worktree's own hostname, so every
		// checkout of a project asks for exactly the same set and none forces a
		// remint. The worktree's hostname needs no entry: `*.<base>` covers it.
		const base = entry.baseHostname || entry.hostname;
		names.add(base);

		const labels = base.split(".");
		for (let start = 0; labels.length - start >= tldLabels + 1; start++) {
			names.add(`*.${labels.slice(start).join(".")}`);
		}
	}

	return [...names].sort();
}

/**
 * Whether a certificate's SAN list covers `hostname`.
 *
 * A wildcard matches exactly one label, and only at the front, the rule
 * browsers apply, so this cannot be a substring check.
 */
export function certificateCovers(
	covered: Iterable<string>,
	hostname: string,
): boolean {
	const names = covered instanceof Set ? covered : new Set(covered);
	if (names.has(hostname)) return true;

	const dot = hostname.indexOf(".");
	if (dot === -1) return false;

	return names.has(`*.${hostname.slice(dot + 1)}`);
}
