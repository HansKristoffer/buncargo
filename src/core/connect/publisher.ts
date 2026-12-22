import { hostname } from "node:os";
import { clamp, exponentialBackoff } from "hanzio";
import { matchesProcessIdentity } from "../process-identity";
import type { RunEntry } from "../run-registry";
import { isTcpPortOpen } from "../tcp-probe";
import { request } from "./client";
import type { SharingIntent } from "./coordinator-state";
import { type Frpc, runningProxies, startFrpc } from "./frpc";
import { createGate } from "./gate";
import { isForgotten } from "./json";
import {
	HEX_ID,
	LEASE_MS,
	type PublicationLease,
	type RunInput,
	ready,
} from "./protocol";
import { runTargets } from "./targets";

/** One publisher per run isolates identity and teardown across worktrees sharing a home. */
export function createPublisher(intent: SharingIntent) {
	let lease: PublicationLease | undefined;
	let deadline = 0;
	/** The running frpc, the publication it logged in as and what it proxies. */
	let tunnel: { frpc: Frpc; user: string; proxies: string } | undefined;
	let current: RunEntry | undefined;
	const gates = new Map<
		string,
		{
			gate: Awaited<ReturnType<typeof createGate>>;
			port: number;
			identity?: string;
		}
	>();

	// Disable every gate before awaiting any close: no target may accept work during teardown.
	const closeGates = async () => {
		for (const entry of gates.values()) {
			entry.gate.disable();
		}
		for (const entry of gates.values()) {
			await entry.gate.close();
		}
		gates.clear();
	};

	const closeTunnel = async () => {
		await tunnel?.frpc.close();
		tunnel = undefined;
	};

	const active = () =>
		performance.now() < deadline &&
		!!current &&
		matchesProcessIdentity(current.pid, current.processIdentity);

	const refresh = async (run: RunEntry) => {
		current = run;
		const targets = runTargets(run);
		await Promise.all(
			targets.map(async (target) => {
				if (ready(target.status) && !(await isTcpPortOpen(target.port))) {
					target.status = "starting";
				}
			}),
		);
		const hasPrimaryApp = targets.some(
			(target) => target.kind === "app" && target.name === run.primaryApp,
		);
		const input: RunInput = {
			sessionId: intent.sessionId,
			name: intent.name,
			hostname: hostname(),
			project: run.projectPrefix,
			branch: run.branch,
			worktree: run.worktree,
			primaryApp: hasPrimaryApp ? run.primaryApp : undefined,
			targets: targets.map(
				({ pid: _pid, processIdentity: _identity, ...target }) => target,
			),
		};

		// Register once, then renew the same publication and report only routes confirmed by frpc.
		const confirmed = tunnel
			? runningProxies(await tunnel.frpc.status().catch(() => ({})))
			: [];
		const started = performance.now();
		const register = () =>
			request<PublicationLease>(intent.origin, "/v1/publications", undefined, {
				tokens: intent.tokens,
				run: input,
				credential: intent.credential,
			});
		// A relay that forgot the publication (collected a day after it expired,
		// or a reset directory) refuses the renewal for good; registration is
		// idempotent by credential, so registering again recovers.
		lease = lease
			? await request<PublicationLease>(
					intent.origin,
					`/v1/publications/${lease.id}`,
					intent.credential,
					{ run: input, confirmed },
					"PUT",
				).catch((error) => {
					if (!isForgotten(error)) throw error;
					return register();
				})
			: await register();
		if (
			!Array.isArray(lease.assignments) ||
			lease.assignments.length > 1024 ||
			lease.credential !== intent.credential ||
			!HEX_ID.test(lease.id)
		) {
			throw new Error("Invalid publication lease");
		}
		deadline = started + clamp(lease.remainingMs, 0, LEASE_MS);

		// frpc logs in as the publication: a new one needs a new login, not a reload.
		if (tunnel && tunnel.user !== lease.user) await closeTunnel();

		// Retire revoked routes and gates whose port or process identity changed before adding routes.
		for (const [id, entry] of gates) {
			const assignment = lease.assignments.find(
				(assignment) => assignment.id === id,
			);
			const target = targets.find(
				(target) => target.id === assignment?.targetId,
			);
			if (
				!target ||
				target.port !== entry.port ||
				target.processIdentity !== entry.identity
			) {
				await entry.gate.close();
				gates.delete(id);
			}
		}

		const proxies: Record<string, unknown>[] = [];
		for (const assignment of lease.assignments) {
			const target = targets.find(
				(target) => target.id === assignment.targetId,
			);
			if (!target || !ready(target.status)) {
				continue;
			}
			if (
				!HEX_ID.test(assignment.id) ||
				assignment.protocol !== target.protocol
			) {
				throw new Error("Invalid proxy allocation");
			}
			let entry = gates.get(assignment.id);
			if (!entry) {
				const gate = await createGate(
					target.port,
					() =>
						active() &&
						(!target.pid ||
							matchesProcessIdentity(target.pid, target.processIdentity)),
				);
				entry = {
					gate,
					port: target.port,
					identity: target.processIdentity,
				};
				gates.set(assignment.id, entry);
			}
			proxies.push({
				name: assignment.id,
				type: assignment.protocol === "http" ? "http" : "stcp",
				localIP: "127.0.0.1",
				localPort: entry.gate.port,
				// Lossless tunnel compression leaves application bytes and debugging unchanged.
				transport: { useCompression: assignment.protocol === "http" },
				...(assignment.protocol === "http"
					? {
							subdomain: assignment.subdomain,
							hostHeaderRewrite: `localhost:${target.port}`,
						}
					: { secretKey: assignment.secretKey }),
			});
		}

		const definitions = JSON.stringify(proxies);
		if (tunnel?.frpc.alive()) {
			// Unchanged proxy definitions must leave open database and streaming connections intact.
			if (tunnel.proxies !== definitions) {
				await tunnel.frpc.reload(proxies);
				tunnel.proxies = definitions;
			}
		} else {
			await closeTunnel();
			if (proxies.length > 0) {
				const frpc = await startFrpc({
					relay: lease.relay,
					user: lease.user,
					credential: intent.credential,
					proxies,
				});
				tunnel = { frpc, user: lease.user, proxies: definitions };
			}
		}
		return { rejectedRecipients: lease.rejectedRecipients };
	};

	let failures = 0;
	let nextAttempt = 0;
	let lastError: unknown;

	return {
		async refresh(run: RunEntry) {
			// Back off a failing publication independently; another worktree can keep renewing.
			if (performance.now() < nextAttempt) {
				throw lastError;
			}
			try {
				const result = await refresh(run);
				failures = 0;
				return result;
			} catch (error) {
				lastError = error;
				const delay = exponentialBackoff(++failures, {
					baseMs: 1000,
					maxMs: 30000,
					jitter: false,
				});
				nextAttempt = performance.now() + delay * (0.8 + Math.random() * 0.2);
				throw error;
			}
		},
		async close() {
			deadline = 0;
			await closeGates();
			await closeTunnel();
			if (lease) {
				await request(
					intent.origin,
					`/v1/publications/${lease.id}`,
					intent.credential,
					undefined,
					"DELETE",
				).catch(() => {
					// The relay expires the publication on its own lease.
				});
			}
		},
	};
}
