import type { NamedHost } from "../../types";
import { processIdentityMatcherAsync } from "../process-identity";
import { ownersAliveSync } from "../process-identity-sync";
import {
	liveNamedHosts,
	loadHostRoutesSync,
	type RouteOwners,
} from "./registry";

/**
 * Route owners judged by process identity, for the CLI's registry writers.
 *
 * Its own module so the daemon, which reaches the registry but must fork
 * nothing, does not carry it: on macOS reading identity takes one `ps` for
 * the whole list. A route with no recorded identity is judged by its pid, and
 * one whose identity cannot be read counts as live, as everywhere liveness is
 * decided.
 */
export const identityRouteOwners: RouteOwners = async (routes) => {
	const matches = await processIdentityMatcherAsync(routes);
	return ({ pid, processIdentity }) => matches(pid, processIdentity);
};

/**
 * The entries of `root`'s plan whose named URL is live
 * ({@link liveNamedHosts}), read the way a `vite.config.ts` calling
 * `getEnvVar` can: synchronously, from the registry alone.
 */
export function readLiveNamedHostsSync(
	root: string,
	plan: readonly NamedHost[],
): NamedHost[] {
	if (plan.length === 0) return [];
	const routes = loadHostRoutesSync().filter((route) => route.root === root);
	return liveNamedHosts({
		root,
		plan,
		routes,
		ownerAlive: ownersAliveSync(
			routes.flatMap((route) => (route.kind === "app" ? [route] : [])),
		),
	});
}
