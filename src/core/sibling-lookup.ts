import { canonicalCheckoutPath } from "./canonical-path";
import { readGitBranch } from "./git-branch";
import {
	groupRunsByCheckout,
	type RunAppEntry,
	type RunEntry,
	type RunServiceEntry,
	readLiveRunsSync,
} from "./run-registry-read";
import { siblingRunOverride } from "./runtime-flags";

/**
 * Lightweight, synchronous sibling-project run lookup via `~/.buncargo/runs.json`.
 *
 * Complements declarative `links` in `dev.config.ts`: callers in `env` or
 * `apps.<name>.envVars` can read a sibling repo's live app or service URL
 * directly (e.g. `lookupRunningApp("backend", "core")?.loopbackUrl`) and
 * fall back to `undefined` when the sibling repo is not running.
 */

export interface RunningEndpoint {
	readonly name: string;
	readonly kind: "app" | "service";
	readonly projectPrefix: string;
	readonly projectName: string;
	readonly root: string;
	readonly worktree: string | null;
	readonly branch?: string;
	readonly profile?: string;
	readonly port: number;
	/** Named HTTPS URL when named hosts are active, else loopback URL. */
	readonly url: string;
	/** Always the loopback URL (`http://localhost:<port>` or service loopback URL). */
	readonly loopbackUrl: string;
	readonly publicUrl?: string;
	readonly status: string;
}

export interface LookupRunningOptions {
	/**
	 * Prefer a running sibling checkout on this Git branch when multiple
	 * checkouts of `projectPrefix` are active. Defaults to the current
	 * checkout's Git branch (read from `cwd`). Set `false` to disable branch
	 * preference and always pick the most recently started run.
	 */
	branch?: string | false;
	/** Match only a specific worktree name (`null` matches the main checkout). */
	worktree?: string | null;
	/** Match only a specific checkout directory path. */
	root?: string;
	/**
	 * Name of an environment variable whose value pins a sibling checkout by
	 * branch name, worktree name, `projectName`, or checkout path. When unset,
	 * `BUNCARGO_LINK_<PROJECT_PREFIX>` is checked automatically.
	 */
	overrideEnvVar?: string;
	/** Exclude runs from this checkout root (canonicalized). */
	excludeRoot?: string;
	/** Directory used to detect the current Git branch and resolve relative override paths. */
	cwd?: string;
	/** Only match ready/reused endpoints (default: `true`). Set `false` to also match `"starting"`. */
	readyOnly?: boolean;
}

/** One checkout's endpoint, and when its runs last started and wrote. */
interface Candidate {
	readonly startedAt: string;
	readonly updatedAt: string;
	readonly endpoint: RunningEndpoint;
}

function matchesSelector(
	{ branch, worktree, projectName, root }: RunningEndpoint,
	selector: string,
	cwd: string,
): boolean {
	return (
		[branch, worktree, projectName].includes(selector) ||
		root === canonicalCheckoutPath(selector, cwd)
	);
}

function isUsable(
	row: RunAppEntry | RunServiceEntry,
	readyOnly: boolean,
): boolean {
	if ("problem" in row && row.problem !== undefined) return false;
	if (row.status === "starting") return !readyOnly;
	return row.status === "ready" || row.status === "reused";
}

/** `ordered`: one checkout's runs, oldest first ({@link groupRunsByCheckout}). */
function checkoutCandidate(
	kind: RunningEndpoint["kind"],
	root: string,
	ordered: readonly RunEntry[],
	name: string,
	readyOnly: boolean,
): Candidate | undefined {
	const newest = ordered[ordered.length - 1];
	const checkout = {
		projectPrefix: newest.projectPrefix,
		projectName: newest.projectName,
		root,
		worktree: newest.worktree,
		branch: ordered.findLast((run) => run.branch !== undefined)?.branch,
		profile: ordered.findLast((run) => run.profile !== undefined)?.profile,
	};

	// Over every session of the checkout (one may own the services and another
	// the apps), the newest that lists the endpoint speaking for it: stopped
	// there, it hides an earlier healthy one.
	let endpoint: RunningEndpoint | undefined;
	for (const run of ordered) {
		const rows = kind === "app" ? run.apps : run.services;
		const row = rows.find((entry) => entry.name === name);
		if (!row) continue;
		const { port, url, loopbackUrl, publicUrl, status } = row;
		if (port === undefined || url === undefined || loopbackUrl === undefined) {
			continue;
		}

		const address = { port, url, loopbackUrl, publicUrl, status };
		endpoint = isUsable(row, readyOnly)
			? { name, kind, ...checkout, ...address }
			: undefined;
	}
	if (!endpoint) return undefined;

	const updated = ordered.map((run) => run.updatedAt).sort();
	return {
		startedAt: newest.startedAt,
		updatedAt: updated[updated.length - 1],
		endpoint,
	};
}

/**
 * Pure sibling endpoint resolver over an explicit run snapshot and environment.
 * Used directly by unit tests and wrapped by {@link lookupRunningApp} and
 * {@link lookupRunningService}.
 */
export function resolveRunningEndpoint(
	kind: "app" | "service",
	projectPrefix: string,
	endpointName: string,
	input: LookupRunningOptions & {
		runs: readonly RunEntry[];
		env: NodeJS.ProcessEnv;
	},
): RunningEndpoint | undefined {
	if (!projectPrefix || !endpointName) return undefined;

	const { cwd = process.cwd(), readyOnly = true } = input;
	const canonicalize = (path: string) => canonicalCheckoutPath(path, cwd);
	const excludedRoot =
		input.excludeRoot === undefined
			? undefined
			: canonicalize(input.excludeRoot);
	const requiredRoot =
		input.root === undefined ? undefined : canonicalize(input.root);

	const byRoot = groupRunsByCheckout(
		input.runs.filter((run) => run.projectPrefix === projectPrefix),
		canonicalize,
	);

	const candidates: Candidate[] = [];
	for (const [root, runs] of byRoot) {
		if (root === excludedRoot) continue;
		if (requiredRoot !== undefined && root !== requiredRoot) continue;
		const candidate = checkoutCandidate(
			kind,
			root,
			runs,
			endpointName,
			readyOnly,
		);
		if (!candidate) continue;
		const { worktree } = candidate.endpoint;
		if (input.worktree !== undefined && worktree !== input.worktree) continue;
		candidates.push(candidate);
	}

	const overrideValue = input.overrideEnvVar
		? input.env[input.overrideEnvVar]?.trim() || undefined
		: undefined;
	const explicitOverride =
		overrideValue ?? siblingRunOverride(projectPrefix, input.env);

	const filtered = explicitOverride
		? candidates.filter(({ endpoint }) =>
				matchesSelector(endpoint, explicitOverride, cwd),
			)
		: candidates;
	if (filtered.length <= 1) return filtered[0]?.endpoint;

	const preferredBranch =
		input.branch === false ? undefined : (input.branch ?? readGitBranch(cwd));
	const onOtherBranch = ({ endpoint }: Candidate) =>
		preferredBranch !== undefined && endpoint.branch !== preferredBranch;

	const [best] = filtered.sort(
		(a, b) =>
			Number(onOtherBranch(a)) - Number(onOtherBranch(b)) ||
			b.startedAt.localeCompare(a.startedAt) ||
			b.updatedAt.localeCompare(a.updatedAt) ||
			a.endpoint.root.localeCompare(b.endpoint.root),
	);
	return best.endpoint;
}

/**
 * Look up a live app endpoint of a sibling buncargo project from
 * `~/.buncargo/runs.json`.
 *
 * When multiple checkouts of `projectPrefix` are running, prefers one on the
 * same Git branch as the current checkout, then the most recently started run.
 * Set `options.overrideEnvVar` or `BUNCARGO_LINK_<PROJECT_PREFIX>` to pin a
 * specific branch, worktree name, `projectName`, or checkout path. Returns
 * `undefined` when no matching live run is active.
 */
export function lookupRunningApp(
	projectPrefix: string,
	appName: string,
	options?: LookupRunningOptions,
): RunningEndpoint | undefined {
	return resolveRunningEndpoint("app", projectPrefix, appName, {
		...options,
		runs: readLiveRunsSync(),
		env: process.env,
	});
}

/**
 * Look up a live service endpoint of a sibling buncargo project from
 * `~/.buncargo/runs.json`.
 *
 * Uses the same deterministic branch-first, newest-first, and override-env
 * resolution as {@link lookupRunningApp}. Returns `undefined` when no
 * matching live run is active.
 */
export function lookupRunningService(
	projectPrefix: string,
	serviceName: string,
	options?: LookupRunningOptions,
): RunningEndpoint | undefined {
	return resolveRunningEndpoint("service", projectPrefix, serviceName, {
		...options,
		runs: readLiveRunsSync(),
		env: process.env,
	});
}
