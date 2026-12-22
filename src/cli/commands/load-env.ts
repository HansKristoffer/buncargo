import { getErrorMessage } from "hanzio";
import { canonicalCheckoutPath } from "../../core/canonical-path";
import { unallocatedPortsMessage } from "../../core/port-exhaustion";
import { type RunEntry, readRunsAndLiveness } from "../../core/run-registry";
import { groupRunsByCheckout } from "../../core/run-registry-read";
import { portOffsetOverride } from "../../core/runtime-flags";
import { requireConfigLocation } from "../../loader/find-config-file";
import type { AnyDevEnvironment } from "../../types";
import * as log from "../log";

/** This checkout's runs, oldest first, without throwaway ones (`buncargo ci`). */
function checkoutRuns(runs: readonly RunEntry[], root: string): RunEntry[] {
	const byRoot = groupRunsByCheckout(runs, canonicalCheckoutPath);
	return byRoot.get(canonicalCheckoutPath(root)) ?? [];
}

/** The active profile recorded on this checkout's newest live run, if any. */
export function selectActiveRunProfile(
	runs: readonly RunEntry[],
	root: string,
): string | undefined {
	return checkoutRuns(runs, root).findLast((run) => run.profile !== undefined)
		?.profile;
}

/**
 * Live service and app ports recorded on this checkout's active runs, merged
 * oldest-to-newest so the newest run wins on overlap.
 */
export function collectActiveRunPorts(
	runs: readonly RunEntry[],
	root: string,
): Record<string, number> {
	const livePorts: Record<string, number> = {};
	for (const run of checkoutRuns(runs, root)) {
		for (const { name, port, status } of [...run.services, ...run.apps]) {
			const down = status === "stopped" || status === "failed";
			if (port !== undefined && !down) livePorts[name] = port;
		}
	}
	return livePorts;
}

/**
 * Load this checkout's environment as an active run sees it: inherits the
 * active run's profile when `profile` is omitted, adopts its live ports,
 * active named hosts and captured values, and throws on config/profile errors.
 */
export async function loadCommandEnv(
	profile?: string,
): Promise<AnyDevEnvironment> {
	const { root } = requireConfigLocation(process.cwd());
	const [
		{ loadDevEnv },
		{ readLiveNamedUrls },
		{ adoptLiveCaptures },
		{ internalsOf },
		{ live: liveRuns },
	] = await Promise.all([
		import("../../loader"),
		import("../../core/checkout-view"),
		import("../../core/run-publish"),
		import("../../environment"),
		// An unreadable runs.json must not keep a command from the config's defaults.
		readRunsAndLiveness().catch(() => ({ live: [] })),
	]);

	const inherited =
		profile === undefined ? selectActiveRunProfile(liveRuns, root) : undefined;
	const load = (active: string | undefined): Promise<AnyDevEnvironment> =>
		loadDevEnv({ fresh: true, profile: active });
	const env = await load(profile ?? inherited).catch((error) => {
		// The recorded profile was removed from dev.config.ts since the run started.
		const isStale =
			inherited !== undefined &&
			/^Unknown profile "/.test(getErrorMessage(error));
		if (!isStale) throw error;
		return load(undefined);
	});
	const internals = internalsOf(env);

	if (portOffsetOverride() === undefined) {
		const livePorts = collectActiveRunPorts(liveRuns, root);
		internals.adoptLivePorts(
			Object.fromEntries(
				Object.entries(livePorts).filter(([key]) =>
					Object.hasOwn(env.ports, key),
				),
			),
		);
	}

	const live =
		env.hosts &&
		readLiveNamedUrls(
			root,
			env.hosts.plan,
			env.ports,
			env.hosts.requireLocalHttps,
		);
	if (live) internals.setNamedHostsActive(true, live);

	adoptLiveCaptures(env, liveRuns);
	return env;
}

/** This checkout's config as `dev` loads it, without a live run's view. */
export async function loadEnv(): Promise<AnyDevEnvironment> {
	const { loadDevEnv } = await import("../../loader");
	return loadDevEnv();
}

/**
 * The environment as this checkout's live run sees it: the active run's
 * profile and ports, the named URLs it serves, and what its apps printed.
 */
export async function loadLiveEnv(
	profile?: string,
): Promise<AnyDevEnvironment> {
	const env = await loadCommandEnv(profile);

	// Answered all the same (`portOffsetProvenance: "unallocated"`): these
	// commands are how an agent finds its way out of a full range.
	if (env.portOffsetProvenance === "unallocated") {
		log.warn(unallocatedPortsMessage(env.root));
	}

	return env;
}
