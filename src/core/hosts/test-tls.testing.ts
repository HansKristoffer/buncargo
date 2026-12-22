import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type LocalProxy, type ProxyOwner, startLocalProxy } from "./proxy";

/**
 * A self-signed pair for `localhost`, `*.localhost`, `127.0.0.1` and `::1`,
 * valid for a century, so tests bind the proxy the one way the daemon does:
 * over TLS.
 */
export const TEST_TLS = {
	cert: readFileSync(join(import.meta.dir, "fixtures/proxy-test.pem"), "utf-8"),
	key: readFileSync(
		join(import.meta.dir, "fixtures/proxy-test-key.pem"),
		"utf-8",
	),
};

/** What `fetch` and `WebSocket` take to accept {@link TEST_TLS}. */
export const ACCEPT_TEST_TLS = { tls: { rejectUnauthorized: false } };

/** An owner with no routes, whose map is always fresh. */
export const TEST_PROXY_OWNER: ProxyOwner = {
	lookup: () => undefined,
	routes: () => ({ hostnames: [], lastReloadAt: Date.now() }),
	refresh: async () => {},
	staleAfterMs: Number.POSITIVE_INFINITY,
	onStale: () => {},
};

/** The proxy over {@link TEST_TLS}, on ports of its own on `127.0.0.1` unless told otherwise. */
export function startTestProxy(
	overrides: Partial<Parameters<typeof startLocalProxy>[0]>,
): Promise<LocalProxy> {
	return startLocalProxy({
		...TEST_PROXY_OWNER,
		tls: TEST_TLS,
		hostnames: ["127.0.0.1"],
		httpsPort: 0,
		httpPort: 0,
		...overrides,
	});
}
