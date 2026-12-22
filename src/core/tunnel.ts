import type {
	AppConfig,
	DevEnvironment,
	PublicTunnelHandle,
	ServiceConfig,
} from "../types";
import { abortableSleep } from "./deadline";
import { appDialAuthority, toPortMap } from "./ports";
import { exposeTunnelStaggerMs } from "./runtime-flags";

export interface PublicExposeTarget {
	kind: "service" | "app";
	name: string;
	port: number;
	/** Where the tunnel dials it, for an app bound to one address (`apps.<name>.host`). */
	authority?: string;
}

export type PublicTunnel = PublicTunnelHandle;

/** The targets `--expose` names, or every one marked `expose: true` without names. */
export function resolveExposeTargets<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
>(
	env: Pick<DevEnvironment<TServices, TApps>, "services" | "apps" | "ports">,
	exposeValue?: string,
): {
	targets: PublicExposeTarget[];
	unknownNames: string[];
	notEnabledNames: string[];
} {
	const ports = toPortMap(env.ports);
	const known = new Map<
		string,
		{ target: PublicExposeTarget; exposed: boolean }
	>();
	for (const [name, service] of Object.entries(env.services)) {
		const port = ports[name];
		if (port === undefined) continue;
		const target = { kind: "service" as const, name, port };
		known.set(name, { target, exposed: service.expose === true });
	}
	for (const [name, app] of Object.entries(env.apps)) {
		const port = ports[name];
		if (port === undefined) continue;
		const authority = appDialAuthority(app.host);
		const target = {
			kind: "app" as const,
			name,
			port,
			...(authority ? { authority } : {}),
		};
		known.set(name, { target, exposed: app.expose === true });
	}

	if (exposeValue === undefined) {
		const exposed = [...known.values()].filter((entry) => entry.exposed);
		return {
			targets: exposed.map((entry) => entry.target),
			unknownNames: [],
			notEnabledNames: [],
		};
	}

	const targets: PublicExposeTarget[] = [];
	const unknownNames: string[] = [];
	const notEnabledNames: string[] = [];
	const names = exposeValue.split(",").map((name) => name.trim());
	for (const name of new Set(names.filter(Boolean))) {
		const entry = known.get(name);
		if (!entry) unknownNames.push(name);
		else if (!entry.exposed) notEnabledNames.push(name);
		else targets.push(entry.target);
	}

	return { targets, unknownNames, notEnabledNames };
}

/**
 * Open a Cloudflare quick tunnel to each target, one after another with a
 * pause between them: trycloudflare.com rate-limits a burst. Any failure, or
 * `signal` firing, closes the tunnels already open.
 */
export async function startPublicTunnels(
	targets: PublicExposeTarget[],
	options: { signal?: AbortSignal } = {},
): Promise<PublicTunnel[]> {
	const { signal } = options;
	const staggerMs = exposeTunnelStaggerMs();
	const tunnels: PublicTunnel[] = [];
	// Loaded on use: only a run that exposes something needs cloudflared.
	const { startQuickTunnel } = await import("./quick-tunnel");

	try {
		for (const [index, target] of targets.entries()) {
			signal?.throwIfAborted();
			if (index > 0 && staggerMs > 0) await abortableSleep(staggerMs, signal);

			const localUrl = `http://${target.authority ?? "localhost"}:${target.port}`;
			// Resolves once cloudflared has printed the public URL.
			const tunnel = await startQuickTunnel({ url: localUrl, signal });
			tunnels.push({
				kind: target.kind,
				name: target.name,
				localUrl,
				publicUrl: tunnel.url.replace(/\/$/, ""),
				close: tunnel.close,
			});
		}

		signal?.throwIfAborted();
		return tunnels;
	} catch (e) {
		await stopPublicTunnels(tunnels);
		throw e;
	}
}

export async function stopPublicTunnels(
	tunnels: PublicTunnel[],
): Promise<void> {
	await Promise.allSettled(tunnels.map((tunnel) => tunnel.close()));
}

/**
 * `current` without the URLs `removed` set: a key whose value has changed
 * since (an app printed a new one) is someone else's and stays.
 */
export function withoutPublicUrls(
	current: Readonly<Record<string, string>>,
	removed: Readonly<Record<string, string>>,
): Record<string, string> {
	return Object.fromEntries(
		Object.entries(current).filter(([key, url]) => removed[key] !== url),
	);
}
