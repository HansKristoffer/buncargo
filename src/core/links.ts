/**
 * Cross-repo linking: resolves another buncargo repo's live run from
 * `~/.buncargo/runs.json` and per-checkout pins in `<root>/.buncargo/links.json`.
 *
 * Pure decisions live in `resolveLinks`, `linkStartupIssues`, `linkedPortsOf`
 * and `pickExportedEnv` (profile overrides in `link-config.ts`); the edge
 * helpers read `links.json` and `runs.json` and pass them in.
 */

import { resolve } from "node:path";
import { isOneOf, isString, pick, typedSwitch } from "hanzio";
import type {
	LinkCandidate,
	LinkInspection,
	LinkStatusKind,
	ResolvedApp,
	ResolvedLink,
	ResolvedLinkConfig,
} from "../types";
import { canonicalCheckoutPath } from "./canonical-path";
import { type CheckoutPresence, checkoutPresence } from "./checkout-presence";
import { withFileLock } from "./file-lock";
import { object, recordOf } from "./json-shape";
import { loopbackUrlPort } from "./loopback-env";
import { readJsonDocumentSync, writeJsonDocument } from "./registry-file";
import {
	groupRunsByCheckout,
	type RunEntry,
	readLiveRuns,
	readLiveRunsSync,
} from "./run-registry";
import { shellQuote } from "./shell-quote";
import { projectStateFilePath } from "./state-paths";

export const LINKS_FILENAME = "links.json";

const isLinksDocument = object({
	version: isOneOf([1] as const),
	pins: recordOf(isString),
});

function getLinkPinsPath(root: string): string {
	return projectStateFilePath(root, LINKS_FILENAME);
}

/** Per-checkout link pins stored in `<root>/.buncargo/links.json`. */
export function readLinkPins(root: string): Record<string, string> {
	const doc = readJsonDocumentSync(getLinkPinsPath(root), isLinksDocument);
	return doc ? { ...doc.pins } : {};
}

/** Apply `set` then `unset` to `<root>/.buncargo/links.json` under its lock. */
export async function updateLinkPins(
	root: string,
	change: { set?: Record<string, string>; unset?: readonly string[] },
): Promise<Record<string, string>> {
	const path = getLinkPinsPath(root);

	return withFileLock(path, async () => {
		const pins = { ...readLinkPins(root), ...change.set };
		for (const key of change.unset ?? []) delete pins[key];

		const sorted = Object.fromEntries(
			Object.entries(pins).sort(([a], [b]) => a.localeCompare(b)),
		);

		await writeJsonDocument(path, { version: 1, pins: sorted });
		return sorted;
	});
}

/** One checkout's live runs ({@link groupRunsByCheckout}) as a link, the newest winning. */
function linkOf(root: string, ordered: readonly RunEntry[]): ResolvedLink {
	const newest = ordered[ordered.length - 1];
	const ports: Record<string, number> = {};
	const urls: Record<string, string> = {};
	const loopbackUrls: Record<string, string> = {};
	const publicUrls: Record<string, string> = {};
	const captured: Record<string, string> = {};
	const env: Record<string, string> = {};
	const appStatuses: Record<string, string> = {};
	const serviceStatuses: Record<string, string> = {};

	for (const run of ordered) {
		for (const row of [...run.apps, ...run.services]) {
			const { name, port, url, loopbackUrl, publicUrl } = row;
			if (port !== undefined) ports[name] = port;
			if (url !== undefined) urls[name] = url;
			if (loopbackUrl !== undefined) loopbackUrls[name] = loopbackUrl;
			if (publicUrl !== undefined) publicUrls[name] = publicUrl;
		}
		for (const app of run.apps) appStatuses[app.name] = app.status;
		for (const { name, problem, status } of run.services) {
			serviceStatuses[name] = problem === undefined ? status : "degraded";
		}
		Object.assign(captured, run.captures);
		Object.assign(env, run.exports);
	}

	return {
		project: newest.projectPrefix,
		projectName: newest.projectName,
		root,
		worktree: newest.worktree,
		branch: ordered.findLast((run) => run.branch !== undefined)?.branch,
		ports,
		urls,
		loopbackUrls,
		publicUrls,
		captured,
		env,
		appStatuses,
		serviceStatuses,
	};
}

/** The endpoints `spec` names that `link` does not serve: all of them without one. */
function missingEndpoints(
	link: ResolvedLink | undefined,
	spec: ResolvedLinkConfig,
): Pick<LinkInspection, "missingApps" | "missingServices"> {
	const isServed = (status: string | undefined) =>
		status === "ready" || status === "reused";
	return {
		missingApps: (spec.apps ?? []).filter(
			(name) => !isServed(link?.appStatuses[name]),
		),
		missingServices: (spec.services ?? []).filter(
			(name) => !isServed(link?.serviceStatuses[name]),
		),
	};
}

export interface LinkResolution {
	readonly inspections: readonly LinkInspection[];
	readonly links: Readonly<Record<string, ResolvedLink | undefined>>;
}

const NO_LINKS: LinkResolution = { inspections: [], links: {} };

/** Whether a config declares any link: without one, nothing is read. */
function hasLinks(
	links: Readonly<Record<string, ResolvedLinkConfig>> | undefined,
): links is Readonly<Record<string, ResolvedLinkConfig>> {
	return links !== undefined && Object.keys(links).length > 0;
}

/** Which checkout a link means, and the live link to it when it runs. */
interface LinkTarget extends Pick<
	LinkInspection,
	"source" | "pinMissing" | "pinProjectMismatch" | "targetRoot" | "link"
> {
	/** The live checkouts it could mean, when several could. */
	ambiguous?: readonly ResolvedLink[];
}

/**
 * Pure link resolution for one checkout against the machine's live runs and
 * this checkout's pins.
 *
 * Precedence:
 * 1. Disabled by active profile → `"disabled"`
 * 2. Explicit pin in `.buncargo/links.json` → exact checkout (never falls back
 *    to another worktree's live run)
 * 3. Live checkouts matching `project` (excluding `root` itself):
 *    - 1 live checkout → `"linked"` (or `"missing-endpoints"`)
 *    - 2+ live checkouts → `"ambiguous"` (never guesses silently)
 *    - 0 live checkouts → `"not-running"`
 */
export function resolveLinks(input: {
	root: string;
	links: Readonly<Record<string, ResolvedLinkConfig>>;
	pins: Readonly<Record<string, string>>;
	liveRuns: readonly RunEntry[];
	checkoutPresence: (path: string) => CheckoutPresence;
	canonicalize: (path: string) => string;
}): LinkResolution {
	const { canonicalize } = input;
	const ownRoot = canonicalize(input.root);
	const live = [...groupRunsByCheckout(input.liveRuns, canonicalize)]
		.filter(([root]) => root !== ownRoot)
		.map(([root, runs]) => linkOf(root, runs))
		.sort((a, b) => a.root.localeCompare(b.root));

	const pinnedTarget = (project: string, root: string): LinkTarget => {
		const running = live.find((link) => link.root === root);
		const link = running?.project === project ? running : undefined;
		return {
			source: "pinned",
			pinMissing: !link && input.checkoutPresence(root) === "deleted",
			pinProjectMismatch: link ? undefined : running?.project,
			targetRoot: root,
			link,
		};
	};
	const liveTarget = (
		project: string,
		configuredPath: string | undefined,
	): LinkTarget => {
		const matching = live.filter((link) => link.project === project);
		if (matching.length > 1) return { source: "none", ambiguous: matching };
		const [link] = matching;
		if (link) return { source: "auto", targetRoot: link.root, link };

		const isThere =
			configuredPath !== undefined &&
			input.checkoutPresence(configuredPath) === "present";
		return { source: "none", targetRoot: isThere ? configuredPath : undefined };
	};

	const inspect = (name: string, spec: ResolvedLinkConfig): LinkInspection => {
		const { project } = spec;
		const pin = input.pins[name];
		const pinnedRoot = pin ? canonicalize(pin) : undefined;
		const configuredPath = spec.path
			? canonicalize(resolve(ownRoot, spec.path))
			: undefined;

		let target: LinkTarget;
		if (spec.disabled) target = { source: pinnedRoot ? "pinned" : "none" };
		else if (pinnedRoot) target = pinnedTarget(project, pinnedRoot);
		else target = liveTarget(project, configuredPath);

		// A link that is off, or could mean several checkouts, misses nothing.
		const { ambiguous = [], link } = target;
		const { missingApps, missingServices } =
			spec.disabled || ambiguous.length > 0
				? { missingApps: [], missingServices: [] }
				: missingEndpoints(link, spec);
		const isComplete = missingApps.length === 0 && missingServices.length === 0;

		let status: LinkStatusKind = "not-running";
		if (spec.disabled) status = "disabled";
		else if (ambiguous.length > 0) status = "ambiguous";
		else if (link) status = isComplete ? "linked" : "missing-endpoints";

		return {
			name,
			project,
			status,
			required: spec.required === true && !spec.disabled,
			source: target.source,
			pinnedRoot,
			pinMissing: target.pinMissing,
			pinProjectMismatch: target.pinProjectMismatch,
			configuredPath,
			targetRoot: target.targetRoot,
			link,
			missingApps,
			missingServices,
			candidates: ambiguous.map((candidate) =>
				pick(candidate, ["root", "projectName", "worktree", "branch"]),
			),
		};
	};

	const inspections = Object.entries(input.links).map(([name, spec]) =>
		inspect(name, spec),
	);
	return {
		inspections,
		links: Object.fromEntries(
			inspections.map(({ name, link }) => [name, link]),
		),
	};
}

function formatCandidate(candidate: LinkCandidate): string {
	const label = candidate.branch ?? candidate.worktree ?? "main";
	return `${candidate.root} (${label})`;
}

/**
 * Actionable startup errors and warnings for a checkout's resolved links.
 * Required links block startup when missing, ambiguous or incomplete; optional
 * links warn only when ambiguous, pinned to a deleted directory, or pinned to
 * a checkout running a different project.
 */
export function linkStartupIssues(inspections: readonly LinkInspection[]): {
	errors: string[];
	warnings: string[];
} {
	const errors: string[] = [];
	const warnings: string[] = [];

	for (const item of inspections) {
		const report = (message: string) => {
			(item.required ? errors : warnings).push(message);
		};
		typedSwitch(item.status, {
			disabled: () => {},
			linked: () => {},
			ambiguous: () => {
				const choices = item.candidates.map(formatCandidate).join(", ");
				const [first] = item.candidates;
				const examplePath = first ? shellQuote(first.root) : "<path>";
				const pinCmd = `bunx buncargo links pin ${item.name} ${examplePath}`;
				report(
					`Link "${item.name}" (project "${item.project}") matched ${item.candidates.length} running checkouts: ${choices}. Pin one with \`${pinCmd}\`.`,
				);
			},
			"not-running": () => {
				if (item.pinProjectMismatch && item.pinnedRoot) {
					report(
						`Link "${item.name}" expects project "${item.project}", but ${item.pinnedRoot} is running "${item.pinProjectMismatch}". Run \`bunx buncargo links unpin ${item.name}\` or pin a "${item.project}" checkout.`,
					);
					return;
				}
				if (item.pinMissing && item.pinnedRoot) {
					report(
						`Link "${item.name}" (project "${item.project}") is pinned to ${item.pinnedRoot}, which does not exist. Run \`bunx buncargo links unpin ${item.name}\` or pin another checkout.`,
					);
					return;
				}
				if (!item.required) return;

				const where = item.targetRoot ? ` in ${item.targetRoot}` : "";
				const startHint = item.targetRoot
					? `Start it with \`cd ${shellQuote(item.targetRoot)} && bunx buncargo dev --detach\`, or pin another checkout with \`bunx buncargo links pin ${item.name} <path>\`.`
					: `Start a checkout of "${item.project}" with \`bunx buncargo dev --detach\`, or pin one with \`bunx buncargo links pin ${item.name} <path>\`.`;
				errors.push(
					`Required link "${item.name}" (project "${item.project}") is not running${where}. ${startHint}`,
				);
			},
			"missing-endpoints": () => {
				if (!item.required) return;
				const parts: string[] = [];
				if (item.missingApps.length > 0) {
					parts.push(`apps: ${item.missingApps.join(", ")}`);
				}
				if (item.missingServices.length > 0) {
					parts.push(`services: ${item.missingServices.join(", ")}`);
				}
				const allStarting =
					item.link !== undefined &&
					item.missingApps.every(
						(name) => item.link?.appStatuses[name] === "starting",
					) &&
					item.missingServices.every(
						(name) => item.link?.serviceStatuses[name] === "starting",
					);
				const location = item.targetRoot ?? item.project;
				if (allStarting) {
					errors.push(
						`Required link "${item.name}" (${location}) is still starting ${parts.join("; ")}. Wait for it with \`cd ${shellQuote(location)} && bunx buncargo wait\` before starting.`,
					);
					return;
				}
				const startApps =
					item.missingApps.length > 0
						? `bunx buncargo dev --detach ${item.missingApps.join(" ")}`
						: "bunx buncargo dev --detach";
				errors.push(
					`Required link "${item.name}" (${location}) is running without expected ${parts.join("; ")}. Start them in ${location} with \`${startApps}\`.`,
				);
			},
		});
	}

	return { errors, warnings };
}

/** Bare `host:port` (e.g. `127.0.0.1:8080`, `localhost:9099`) for emulator hosts. */
const LOOPBACK_HOST_PORT =
	/^(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0):(\d{1,5})$/i;

/**
 * Every port owned by a live linked checkout: its apps, services and any
 * loopback `host:port` or URL in its exported env (e.g. Firebase emulators).
 * Used to keep `strayLoopbackUrls` and `buildEnvFingerprint` accurate.
 */
export function linkedPortsOf(
	links: Readonly<Record<string, ResolvedLink | undefined>>,
): Set<number> {
	const ports = new Set<number>();
	for (const link of Object.values(links)) {
		if (!link) continue;
		for (const port of Object.values(link.ports)) ports.add(port);
		for (const value of Object.values(link.env)) {
			const urlPort = loopbackUrlPort(value);
			if (urlPort !== undefined) {
				ports.add(urlPort);
				continue;
			}
			const match = LOOPBACK_HOST_PORT.exec(value.trim());
			if (match) ports.add(Number(match[1]));
		}
	}
	return ports;
}

/** Pick only the explicitly allow-listed non-secret keys for publishing to `runs.json`. */
export function pickExportedEnv(
	vars: Readonly<Record<string, string>>,
	keys: readonly string[] | undefined,
): Record<string, string> {
	if (!keys || keys.length === 0) return {};
	const exported: Record<string, string> = {};
	for (const key of keys) {
		const value = vars[key];
		if (value !== undefined) exported[key] = value;
	}
	return exported;
}

/** Resolve links against an already-fetched set of live runs (zero extra `runs.json` reads). */
export function resolveLinksFromRuns(
	root: string,
	links: Readonly<Record<string, ResolvedLinkConfig>> | undefined,
	liveRuns: readonly RunEntry[],
): LinkResolution {
	if (!hasLinks(links)) return NO_LINKS;
	return resolveLinks({
		root,
		links,
		pins: readLinkPins(root),
		liveRuns,
		checkoutPresence,
		canonicalize: canonicalCheckoutPath,
	});
}

/** Synchronous live link resolution, for `getEnvVar`, `buildEnvVars` and `env.links`. */
export function resolveLiveLinksSync(
	root: string,
	links: Readonly<Record<string, ResolvedLinkConfig>> | undefined,
): LinkResolution {
	if (!hasLinks(links)) return NO_LINKS;
	return resolveLinksFromRuns(root, links, readLiveRunsSync());
}

/** Async live link resolution, for `buncargo links`, `doctor` and `prepare()`. */
export async function resolveLiveLinksAsync(
	root: string,
	links: Readonly<Record<string, ResolvedLinkConfig>> | undefined,
): Promise<LinkResolution> {
	if (!hasLinks(links)) return NO_LINKS;
	return resolveLinksFromRuns(root, links, await readLiveRuns());
}

function sortedRecord<T>(
	record: Readonly<Record<string, T>>,
): Record<string, T> {
	return Object.fromEntries(
		Object.entries(record).sort(([a], [b]) => a.localeCompare(b)),
	);
}

/**
 * Stable fingerprint of a linked checkout's settled state, or `undefined`
 * while the linked checkout is mid-startup (`"starting"` or claimed with no
 * apps/services yet), so dependent apps do not restart before the linked repo
 * finishes booting.
 */
export function linkReadyFingerprint(
	link: ResolvedLink | undefined,
	spec: ResolvedLinkConfig,
): string | undefined {
	if (spec.disabled) return "disabled";
	if (!link) return "down";

	const { appStatuses, serviceStatuses } = link;
	const statuses = [
		...Object.values(appStatuses),
		...Object.values(serviceStatuses),
	];
	if (statuses.length === 0) return undefined;

	const anyStarting = statuses.includes("starting");
	const expected = [
		...(spec.apps ?? []).map((name) => appStatuses[name]),
		...(spec.services ?? []).map((name) => serviceStatuses[name]),
	];
	if (expected.length === 0 && anyStarting) return undefined;
	for (const status of expected) {
		if (status === "starting") return undefined;
		if (status === undefined && anyStarting) return undefined;
		if (status !== "ready" && status !== "reused") return "incomplete";
	}

	return JSON.stringify({
		root: link.root,
		ports: sortedRecord(link.ports),
		urls: sortedRecord(link.urls),
		loopbackUrls: sortedRecord(link.loopbackUrls),
		publicUrls: sortedRecord(link.publicUrls),
		captured: sortedRecord(link.captured),
		env: sortedRecord(link.env),
	});
}

/**
 * Apps that should restart when `changedAliases` (none of a disabled link)
 * update: every app whose `restartOn` includes `links.<alias>`, plus every app
 * when that link sets `onChange: "restart"`.
 */
export function appsToRestartForLinks(
	apps: Readonly<Record<string, Pick<ResolvedApp, "restartOn">>>,
	linksConfig: Readonly<Record<string, ResolvedLinkConfig>>,
	changedAliases: readonly string[],
): { app: string; links: string[] }[] {
	const restartsAll = changedAliases.filter(
		(alias) => linksConfig[alias].onChange === "restart",
	);
	return Object.entries(apps).flatMap(([app, { restartOn }]) => {
		const own = changedAliases.filter((alias) =>
			restartOn?.includes(`links.${alias}`),
		);
		const links = [...new Set([...restartsAll, ...own])];
		return links.length > 0 ? [{ app, links }] : [];
	});
}

/** Whether any app in `apps` reacts to changes in `linksConfig`. */
export function hasReactiveLinks(
	apps: Readonly<Record<string, Pick<ResolvedApp, "restartOn">>>,
	linksConfig: Readonly<Record<string, ResolvedLinkConfig>>,
): boolean {
	const active = Object.keys(linksConfig).filter(
		(alias) => !linksConfig[alias].disabled,
	);
	return appsToRestartForLinks(apps, linksConfig, active).length > 0;
}
