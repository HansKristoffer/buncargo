import { describe, expect, it } from "bun:test";
import { resolveApps } from "../config/resolve";
import {
	healthRetryDelayMs,
	waitForDevServers,
	waitForServer,
} from "./network";

describe("waitForDevServers", () => {
	it("skips apps with healthEndpoint: false", async () => {
		const apps = resolveApps({
			metro: {
				port: 1,
				devCommand: "bunx expo start",
				healthEndpoint: false,
			},
		});
		await expect(
			waitForDevServers(apps, { metro: 1 }, { verbose: false }),
		).resolves.toBeUndefined();
	});
});

describe("readiness elapsed time and HTTP semantics", () => {
	it("rejects a missing explicit health endpoint but permits a missing root page", async () => {
		const server = Bun.serve({
			port: 0,
			fetch: () => new Response("missing", { status: 404 }),
		});
		try {
			await expect(
				waitForServer(server.url.href, { timeout: 10_000 }),
			).resolves.toBeUndefined();
			await expect(
				waitForDevServers(
					resolveApps({
						web: {
							port: Number(server.port),
							devCommand: "bun dev",
							healthEndpoint: "/health",
							healthTimeout: 80,
						},
					}),
					{ web: Number(server.port) },
					{ verbose: false },
				),
			).rejects.toThrow("did not respond");
		} finally {
			server.stop(true);
		}
	});

	it("clamps a stalled HTTP request to the total budget", async () => {
		const server = Bun.serve({
			port: 0,
			fetch: () => new Promise<Response>(() => {}),
		});
		const start = performance.now();
		try {
			await expect(
				waitForServer(server.url.href, { timeout: 80 }),
			).rejects.toThrow("80ms");
			// Unclamped, the stalled request would hold for the 5s per-probe cap.
			expect(performance.now() - start).toBeLessThan(2500);
		} finally {
			server.stop(true);
		}
	});

	it("keeps polling until the server turns ready", async () => {
		const start = performance.now();
		let requests = 0;
		const server = Bun.serve({
			port: 0,
			fetch: () => {
				requests++;
				return new Response("", {
					status: performance.now() - start > 80 ? 200 : 503,
				});
			},
		});
		try {
			await waitForServer(server.url.href, { timeout: 3000 });
			expect(requests).toBeGreaterThan(1);
		} finally {
			server.stop(true);
		}
	});

	it("retries a quick server before the old 200ms interval", async () => {
		const requests: number[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: () => {
				requests.push(performance.now());
				return new Response("", { status: requests.length === 2 ? 200 : 503 });
			},
		});
		try {
			await waitForServer(server.url.href, { timeout: 1000 });
			expect(requests).toHaveLength(2);
			expect((requests[1] ?? 0) - (requests[0] ?? 0)).toBeLessThan(180);
		} finally {
			server.stop(true);
		}
	});

	it("backs off from 20ms and never waits more than 100ms between probes", () => {
		expect([1, 2, 3, 4, 5, 6].map(healthRetryDelayMs)).toEqual([
			20, 40, 80, 100, 100, 100,
		]);
	});

	it("honors an explicit fixed interval", async () => {
		const requests: number[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: () => {
				requests.push(performance.now());
				return new Response("", { status: requests.length === 2 ? 200 : 503 });
			},
		});
		try {
			await waitForServer(server.url.href, { timeout: 1000, interval: 80 });
			expect((requests[1] ?? 0) - (requests[0] ?? 0)).toBeGreaterThanOrEqual(
				70,
			);
		} finally {
			server.stop(true);
		}
	});

	it("cancels sibling probes when one app fails readiness", async () => {
		const server = Bun.serve({
			port: 0,
			fetch: () => new Response("", { status: 503 }),
		});
		const start = performance.now();
		try {
			await expect(
				waitForDevServers(
					resolveApps({
						a: {
							port: Number(server.port),
							devCommand: "bun dev",
							healthTimeout: 50,
						},
						b: {
							port: Number(server.port),
							devCommand: "bun dev",
							healthTimeout: 10000,
						},
					}),
					{ a: Number(server.port), b: Number(server.port) },
					{ verbose: false },
				),
			).rejects.toThrow("50ms");
			// Far inside b's 10s budget: a's failure ends the wait.
			expect(performance.now() - start).toBeLessThan(2500);
		} finally {
			server.stop(true);
		}
	});
});
