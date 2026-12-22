import type { startEgressGuardProxy as start } from "./proxy";

export type { EgressGuardProxy } from "./proxy";
export {
	buildNoProxyList,
	EGRESS_GUARD_ENV_KEYS,
	egressGuardEnv,
	guardsApp,
	guardsTask,
	supportsDisableWarning,
	supportsNodeEnvProxy,
	withEnvProxyWarningOff,
} from "./rules";

/** The proxy, loaded on use: every command loads this index, few runs are guarded. */
export const startEgressGuardProxy: typeof start = async (guard, say) =>
	(await import("./proxy")).startEgressGuardProxy(guard, say);
