/**
 * Cloudflare Quick Tunnel via the cloudflared CLI (same approach as unjs/untun).
 * License / download flow adapted from unjs/untun (MIT).
 */

import { abortableSleep } from "../deadline";
import {
	quickTunnelMaxAttempts,
	quickTunnelRetryBaseMs,
} from "../runtime-flags";
import { startCloudflaredTunnel } from "./cloudflared-process";
import { ensureCloudflared } from "./install";

/** True when trycloudflare.com is overloaded / rate-limited or returns non-JSON (cloudflared then errors on unmarshal). */
export function isRetryableQuickTunnelError(message: string): boolean {
	return (
		message.includes("429") ||
		message.includes("Too Many Requests") ||
		message.includes('status_code="429') ||
		// Plain-text "error" or HTML error pages, see cloudflare/cloudflared#972
		message.includes("failed to unmarshal quick Tunnel") ||
		message.includes("failed to unmarshall quick Tunnel") ||
		message.includes("Error unmarshaling QuickTunnel") ||
		message.includes("invalid character '<'") ||
		message.includes("quick tunnel URL timed out")
	);
}

/**
 * Start a Cloudflare quick tunnel to a local HTTP(S) URL and wait for its
 * public URL, retrying while trycloudflare.com is overloaded. Installs
 * cloudflared first when it is missing.
 */
export async function startQuickTunnel(opts: {
	url: string;
	signal?: AbortSignal;
}): Promise<{ url: string; close: () => Promise<void> }> {
	const { url, signal } = opts;
	signal?.throwIfAborted();
	console.log(`Starting cloudflared tunnel to ${url}`);

	const binary = await ensureCloudflared(signal);
	const maxAttempts = quickTunnelMaxAttempts();
	const baseMs = quickTunnelRetryBaseMs();

	for (let attempt = 1; ; attempt++) {
		signal?.throwIfAborted();
		const tunnel = startCloudflaredTunnel(url, { binary, signal });
		try {
			return { url: await tunnel.url, close: tunnel.close };
		} catch (e) {
			try {
				await tunnel.close();
			} catch {
				/* ignore */
			}
			signal?.throwIfAborted();
			if (attempt >= maxAttempts || !isRetryableQuickTunnelError(String(e))) {
				throw e;
			}

			const delayMs = baseMs * attempt;
			console.log(
				`Cloudflare quick tunnel temporarily unavailable (${attempt}/${maxAttempts}), retrying in ${delayMs}ms…`,
			);
			await abortableSleep(delayMs, signal);
		}
	}
}
