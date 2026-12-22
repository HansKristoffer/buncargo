/**
 * Spawn cloudflared and parse the quick-tunnel public URL from output.
 * Derived from unjs/untun (MIT), originally forked from node-cloudflared.
 */
import type { ChildProcess } from "node:child_process";
import { abortError } from "../deadline";
import { spawnGuarded } from "../process/child-guard";
import { terminateOwnedProcess } from "../process/terminate";

/** Primary: ASCII box line from cloudflared (`|  https://…  |`). */
const urlRegexPipe = /\|\s+(https?:\/\/\S+)/;
/** Fallback: URL may appear without the leading pipe if logs wrap or format changes. */
const urlRegexTryCloudflare =
	/(https:\/\/[a-zA-Z0-9][-a-zA-Z0-9.]*\.trycloudflare\.com)\b/;

const MAX_CAPTURED_LOG = 24_000;

export function parseQuickTunnelUrlFromOutput(log: string): string | null {
	const pipe = log.match(urlRegexPipe);
	if (pipe?.[1]) {
		return pipe[1];
	}
	const direct = log.match(urlRegexTryCloudflare);
	return direct?.[1] ?? null;
}

/**
 * cloudflared is buncargo's own tool: it never sees the connect tokens.
 *
 * It runs under a child guard, so a buncargo that is hard-killed takes it
 * down too instead of leaving a public tunnel open. `child` is the guard;
 * it leads a process group that holds cloudflared, which `close` signals.
 */
export function startCloudflaredTunnel(
	localUrl: string,
	lifecycle: {
		binary: string;
		signal?: AbortSignal;
		/** How long to wait for the public URL; `0` waits for good. */
		timeoutMs: number;
		/** How long the process group has between TERM and KILL. */
		graceMs: number;
	},
): {
	url: Promise<string>;
	child: ChildProcess;
	close: () => Promise<void>;
} {
	const { binary, signal, timeoutMs, graceMs } = lifecycle;
	signal?.throwIfAborted();
	const child = spawnGuarded(
		binary,
		["tunnel", "--url", localUrl, "--no-tls-verify"],
		{ output: "pipe", detached: true },
	);

	// The first outcome wins: settling a settled promise does nothing.
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const timer =
		timeoutMs > 0
			? setTimeout(() => {
					const message = `quick tunnel URL timed out after ${timeoutMs}ms (no public URL from cloudflared)`;
					reject(new Error(message));
				}, timeoutMs)
			: undefined;

	let output = "";
	const append = (data: Buffer) => {
		output = `${output}${data.toString()}`.slice(-MAX_CAPTURED_LOG);
		const url = parseQuickTunnelUrlFromOutput(output);
		if (url) resolve(url);
	};
	child.stdout?.on("data", append).on("error", reject);
	child.stderr?.on("data", append).on("error", reject);

	child.on("exit", (code, exitSignal) => {
		signal?.removeEventListener("abort", onAbort);
		const tail = output.trimEnd();
		const excerpt = tail.length > 1200 ? `…${tail.slice(-1200)}` : tail;
		const detail = excerpt ? `\ncloudflared output (tail):\n${excerpt}` : "";
		reject(
			new Error(
				`cloudflared exited before a tunnel URL was parsed (code=${code}, signal=${exitSignal ?? "none"}). ` +
					`Parallel quick-tunnel requests are often rate-limited; buncargo starts tunnels sequentially with a short pause. ` +
					`If this persists, try fewer expose targets or increase BUNCARGO_EXPOSE_TUNNEL_STAGGER_MS.${detail}`,
			),
		);
	});
	child.on("error", reject);

	let closing: Promise<void> | undefined;
	const close = (): Promise<void> => {
		closing ??= (async () => {
			signal?.removeEventListener("abort", onAbort);
			reject(new Error("Quick tunnel was closed before its URL was ready"));
			await terminateOwnedProcess(child, graceMs);
		})();
		return closing;
	};
	const onAbort = () => {
		reject(abortError(signal));
		void close().catch(() => {});
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	if (signal?.aborted) onAbort();

	const url = promise
		.finally(() => clearTimeout(timer))
		.catch(async (error: unknown) => {
			try {
				await close();
			} catch (cleanupError) {
				throw new AggregateError(
					[error, cleanupError],
					"Quick tunnel failed and could not be stopped",
				);
			}
			throw error;
		});
	// Low-level callers may close before awaiting the URL. Keep that rejection
	// handled while preserving the rejecting promise returned to callers.
	void url.catch(() => {});
	return { url, child, close };
}
