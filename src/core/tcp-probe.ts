/**
 * Whether something accepts TCP connections on `port`, not who owns it: that
 * is `getPortOwner` in `core/process`. Keep this file free of imports, since
 * the hosts and connect daemons bundle it.
 */
export function isTcpPortOpen(
	port: number,
	host = "127.0.0.1",
	timeoutMs = 1000,
	signal?: AbortSignal,
): Promise<boolean> {
	return new Promise((resolve) => {
		if (signal?.aborted) return resolve(false);

		// Loaded on use: `node:net` costs every command that imports this ~10 ms.
		const socket = process.getBuiltinModule("node:net").connect({ port, host });
		const finish = (open: boolean) => {
			signal?.removeEventListener("abort", onAbort);
			socket.removeAllListeners();
			socket.destroy();
			resolve(open);
		};
		const onAbort = () => finish(false);

		signal?.addEventListener("abort", onAbort, { once: true });
		socket.setTimeout(timeoutMs);
		socket.once("connect", () => finish(true));
		socket.once("timeout", () => finish(false));
		socket.once("error", () => finish(false));
	});
}
