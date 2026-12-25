import { afterEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isProcessAlive } from "../process/lifecycle";
import { until, useTempDirs, withEnv } from "../test-env.testing";
import {
	parseQuickTunnelUrlFromOutput,
	startCloudflaredTunnel,
} from "./cloudflared-process";

const tempDir = useTempDirs();

describe("parseQuickTunnelUrlFromOutput", () => {
	it("parses URL from ASCII box pipe line", () => {
		const log = `
2024-01-01T00:00:00Z INF +--------------------------------------------------------------------------------------------+
2024-01-01T00:00:00Z INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable): |
2024-01-01T00:00:00Z INF |  https://foo-bar-baz.trycloudflare.com                                                    |
2024-01-01T00:00:00Z INF +--------------------------------------------------------------------------------------------+
`;
		expect(parseQuickTunnelUrlFromOutput(log)).toBe(
			"https://foo-bar-baz.trycloudflare.com",
		);
	});

	it("parses trycloudflare URL without relying on the pipe prefix", () => {
		const log = `some noise https://x.trycloudflare.com/path more`;
		expect(parseQuickTunnelUrlFromOutput(log)).toBe(
			"https://x.trycloudflare.com",
		);
	});

	it("does not take a cut-off URL for the tunnel's", () => {
		expect(parseQuickTunnelUrlFromOutput("INF |  https://foo-b")).toBeNull();
	});
});

const LOCAL_URL = "http://localhost:3000";
const LIMITS = { timeoutMs: 10_000, graceMs: 60 };

describe("cloudflared process ownership", () => {
	const tunnels: ReturnType<typeof startCloudflaredTunnel>[] = [];
	afterEach(async () => {
		await Promise.allSettled(tunnels.splice(0).map((tunnel) => tunnel.close()));
	});
	/** A stand-in cloudflared that ignores SIGTERM and records its pid. */
	function fixture(output = "") {
		const dir = tempDir("buncargo-tunnel-child-");
		const path = join(dir, "cloudflared");
		const pidfile = join(dir, "pid");
		writeFileSync(
			path,
			`#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(pidfile)}, String(process.pid));\nprocess.on("SIGTERM", () => {});\n${output}\nsetInterval(() => {}, 1000);\n`,
		);
		chmodSync(path, 0o755);
		return path;
	}
	function stubPid(binary: string): number | undefined {
		const pidfile = join(binary, "..", "pid");
		return existsSync(pidfile)
			? Number(readFileSync(pidfile, "utf8"))
			: undefined;
	}
	it("terminates a child ignoring TERM before reporting URL timeout", async () => {
		const tunnel = startCloudflaredTunnel(LOCAL_URL, {
			...LIMITS,
			binary: fixture(),
			timeoutMs: 100,
		});
		tunnels.push(tunnel);
		await expect(tunnel.url).rejects.toThrow("timed out");
		expect(tunnel.child.pid && isProcessAlive(tunnel.child.pid)).toBe(false);
	});
	it("rejects when cloudflared fails to reach Cloudflare's API", async () => {
		const tunnel = startCloudflaredTunnel(LOCAL_URL, {
			...LIMITS,
			binary: fixture(
				`console.error('failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": dial tcp: i/o timeout');\nprocess.exit(1);`,
			),
		});
		tunnels.push(tunnel);
		await expect(tunnel.url).rejects.toThrow("failed to request quick Tunnel");
	});
	it("cancels URL startup and waits for owned child termination", async () => {
		const controller = new AbortController();
		const tunnel = startCloudflaredTunnel(LOCAL_URL, {
			...LIMITS,
			binary: fixture(),
			signal: controller.signal,
		});
		tunnels.push(tunnel);
		setTimeout(() => controller.abort(new Error("cancelled")), 50);
		await expect(tunnel.url).rejects.toThrow("cancelled");
		expect(tunnel.child.pid && isProcessAlive(tunnel.child.pid)).toBe(false);
	});
	it("closes a ready tunnel idempotently with confirmed exit", async () => {
		const tunnel = startCloudflaredTunnel(LOCAL_URL, {
			...LIMITS,
			binary: fixture('console.log("https://fixture.trycloudflare.com");'),
		});
		tunnels.push(tunnel);
		expect(await tunnel.url).toBe("https://fixture.trycloudflare.com");
		await Promise.all([tunnel.close(), tunnel.close()]);
		expect(tunnel.child.pid && isProcessAlive(tunnel.child.pid)).toBe(false);
	});
	it("stops cloudflared itself, not only its guard, on close", async () => {
		const binary = fixture('console.log("https://fixture.trycloudflare.com");');
		const tunnel = startCloudflaredTunnel(LOCAL_URL, { ...LIMITS, binary });
		tunnels.push(tunnel);
		await tunnel.url;
		const pid = stubPid(binary);
		expect(pid && isProcessAlive(pid)).toBe(true);
		await tunnel.close();
		expect(pid && isProcessAlive(pid)).toBe(false);
	});
	// SIGKILL runs no handler of ours, so only the guard's stdin closing can
	// take cloudflared down; spawned detached on its own, it kept the tunnel open.
	it("takes cloudflared down when buncargo is hard-killed", async () => {
		const binary = fixture();
		const script = join(binary, "..", "run.ts");
		writeFileSync(
			script,
			`import { startCloudflaredTunnel } from ${JSON.stringify(join(import.meta.dir, "cloudflared-process.ts"))};
startCloudflaredTunnel("http://localhost:3000", { binary: ${JSON.stringify(binary)}, timeoutMs: 0, graceMs: 60 }).url.catch(() => {});
setInterval(() => {}, 1000);`,
		);
		const parent = spawn(process.execPath, [script], { stdio: "ignore" });
		const exited = new Promise<void>((resolve) =>
			parent.once("exit", () => resolve()),
		);
		let pid: number | undefined;
		try {
			pid = await until(() => stubPid(binary), {
				what: "the stand-in cloudflared to start",
			});
			expect(isProcessAlive(pid)).toBe(true);
			parent.kill("SIGKILL");
			await exited;
			const started = pid;
			await until(() => !isProcessAlive(started), {
				what: "cloudflared to exit with its parent",
			});
		} finally {
			parent.kill("SIGKILL");
			if (pid && isProcessAlive(pid)) process.kill(pid, "SIGKILL");
		}
	}, 10_000);
	it("keeps the connect tokens out of cloudflared's environment", async () => {
		const tunnel = withEnv({ BUNCARGO_CONNECT_TOKENS: "bc_share_secret" }, () =>
			startCloudflaredTunnel(LOCAL_URL, {
				...LIMITS,
				binary: fixture(
					'console.log("https://" + (process.env.BUNCARGO_CONNECT_TOKENS ? "leaked" : "clean") + ".trycloudflare.com");',
				),
			}),
		);
		tunnels.push(tunnel);
		expect(await tunnel.url).toBe("https://clean.trycloudflare.com");
	});
});
