/**
 * A real cloudflared quick tunnel, opt-in because Cloudflare rate-limits
 * `api.trycloudflare.com`: `bun run test:integration-cloudflared`.
 */

import { describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { optedIn } from "../test-env.testing";
import { startQuickTunnel } from "./index";

const execFileAsync = promisify(execFile);

async function curlPublicUrlWhenReady(publicUrl: string): Promise<string> {
	const maxAttempts = 15;
	const delayMs = 2000;
	let lastError: unknown;
	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		try {
			const { stdout } = await execFileAsync("curl", [
				"-fsSL",
				"--connect-timeout",
				"5",
				"--max-time",
				"12",
				"--retry",
				"0",
				publicUrl,
			]);
			return String(stdout);
		} catch (e) {
			lastError = e;
		}
		await Bun.sleep(delayMs);
	}
	throw new Error(
		`Tunnel URL not reachable after ${maxAttempts} attempts. Last error: ${String(lastError)}`,
	);
}

describe("startQuickTunnel (real cloudflared)", () => {
	it.skipIf(!optedIn("BUNCARGO_TEST_CLOUDFLARED"))(
		"routes HTTPS traffic from its public URL to Bun.serve",
		async () => {
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch: () => new Response("ok"),
			});
			let tunnel: Awaited<ReturnType<typeof startQuickTunnel>> | undefined;
			try {
				tunnel = await startQuickTunnel({
					url: `http://127.0.0.1:${server.port}`,
				});
				expect(tunnel.url).toMatch(/^https:\/\/.*cloudflare/i);

				const body = await curlPublicUrlWhenReady(tunnel.url);
				expect(body.trim()).toBe("ok");
			} finally {
				await tunnel?.close();
				server.stop();
			}
		},
		{ timeout: 240_000 },
	);
});
