import { networkInterfaces } from "node:os";
import { exponentialBackoff } from "hanzio";
import type { ResolvedApp } from "../types";
import { abortableSleep, remainingTime, withDeadline } from "./deadline";
import { appDialAuthority } from "./ports";
import { localIpOverride } from "./runtime-flags";
import { recordStartupMetric } from "./startup-metrics";
import {
	formatDone,
	formatUrl,
	formatWait,
	SLOW_STEP_MS,
	scheduleLog,
} from "./style";

/**
 * The machine's local IP address, for mobile device connectivity: the first
 * non-internal IPv4 address (else `127.0.0.1`), unless `BUNCARGO_LOCAL_IP`
 * names one, as on a server whose first interface is its public address.
 */
export function getLocalIp(): string {
	const override = localIpOverride();
	if (override) return override;

	const interfaces = networkInterfaces();

	for (const name of Object.keys(interfaces)) {
		const nets = interfaces[name];
		if (!nets) continue;

		for (const net of nets) {
			if (net.family === "IPv4" && !net.internal) {
				return net.address;
			}
		}
	}

	return "127.0.0.1";
}

export interface WaitForServerOptions {
	/** Timeout in milliseconds */
	timeout?: number;
	/** Fixed polling interval in milliseconds. By default {@link healthRetryDelayMs}. */
	interval?: number;
	/** Cancel readiness and outstanding probes. */
	signal?: AbortSignal;
	/** Require a successful HTTP response (explicit app endpoints use this). */
	strict?: boolean;
	/** Log progress */
	verbose?: boolean;
}

/**
 * How long a health probe waits before retry `attempt` (1-based): 20, 40, 80,
 * then every 100 ms. The probe is one loopback request, so a short cap is
 * cheap, and the cap is the most a ready app waits to be seen as ready.
 */
export function healthRetryDelayMs(attempt: number): number {
	return exponentialBackoff(attempt, { baseMs: 20, maxMs: 100, jitter: false });
}

/**
 * Wait for an HTTP server to respond.
 */
export async function waitForServer(
	url: string,
	options: WaitForServerOptions = {},
): Promise<void> {
	const {
		timeout = 30000,
		interval,
		verbose = false,
		signal,
		strict = false,
	} = options;
	const deadline = performance.now() + timeout;

	let attempts = 0;
	while (remainingTime(deadline) > 0) {
		signal?.throwIfAborted();
		if (attempts > 0) recordStartupMetric("healthRetries");
		attempts++;

		try {
			const ready = await withDeadline(
				async (probeSignal) => {
					const response = await fetch(url, { signal: probeSignal });
					const healthy = response.ok || (!strict && response.status === 404);
					await response.body?.cancel();
					return healthy;
				},
				Math.min(5000, remainingTime(deadline)),
				signal,
			);

			if (ready) {
				if (verbose && attempts >= 5) {
					console.log(
						formatDone(`${formatUrl(url)} ready after ${attempts} attempts`),
					);
				}
				return;
			}
		} catch {
			// A refused or timed-out probe is retried until the deadline; a cancelled wait is not.
			signal?.throwIfAborted();
		}

		const retryDelay = interval ?? healthRetryDelayMs(attempts);
		await abortableSleep(Math.min(retryDelay, remainingTime(deadline)), signal);
	}

	signal?.throwIfAborted();
	throw new Error(
		`Server at ${url} did not respond within ${timeout}ms after ${attempts} attempts`,
	);
}

export async function waitForDevServers(
	apps: Record<string, ResolvedApp>,
	ports: Record<string, number>,
	options: {
		verbose?: boolean;
		productionBuild?: boolean;
		signal?: AbortSignal;
		onAppReady?: (name: string) => void;
		logReady?: boolean;
	} = {},
): Promise<void> {
	const { verbose = true } = options;
	const controller = new AbortController();
	const cancel = () => controller.abort(options.signal?.reason);

	if (options.signal?.aborted) cancel();
	else options.signal?.addEventListener("abort", cancel, { once: true });

	let showedWait = false;

	const cancelWait = verbose
		? scheduleLog(SLOW_STEP_MS, () => {
				showedWait = true;
				console.log(formatWait("Waiting for servers to be ready..."));
			})
		: () => {};

	const promises: Promise<void>[] = [];

	for (const [name, app] of Object.entries(apps)) {
		const { readiness } = app;
		// Ready by its output, which `startDevServers` waits for, or by
		// nothing; a port-only app is waited for only behind its `prodCommand`.
		const waitsOnPort =
			readiness.kind === "http" &&
			(app.devCommand !== false ||
				(options.productionBuild === true && app.prodCommand !== undefined));
		if (!waitsOnPort || app.port === undefined) continue;

		const authority = appDialAuthority(app.host) ?? "localhost";
		const url = `http://${authority}:${ports[name]}${readiness.path}`;

		promises.push(
			waitForServer(url, {
				timeout: app.healthTimeout,
				verbose,
				signal: controller.signal,
				strict: readiness.declared,
			}).then(() => {
				options.onAppReady?.(name);
			}),
		);
	}

	try {
		await Promise.all(promises);
	} finally {
		controller.abort();
		options.signal?.removeEventListener("abort", cancel);
		cancelWait();
	}

	if (showedWait && options.logReady !== false) {
		console.log(formatDone("All servers ready"));
	}
}
