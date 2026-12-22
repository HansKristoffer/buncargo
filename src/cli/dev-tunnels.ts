import { anySignal } from "hanzio";
import { CancelledError } from "../core/errors";
import { patchCurrentRun } from "../core/run-publish";
import { findRunsByRoot, type RunEntry } from "../core/run-registry";
import { acquireChecked } from "../core/scope";
import {
	type PublicExposeTarget,
	type PublicTunnel,
	resolveExposeTargets,
	type startPublicTunnels,
	stopPublicTunnels,
	withoutPublicUrls,
} from "../core/tunnel";
import type {
	AnyDevEnvironment,
	DevEnvironmentTunnelLog,
	EnvironmentLogSelection,
} from "../types";
import * as log from "./log";

interface PlanExposeInput {
	/** Raw `--expose[=a,b]` value; undefined means "everything exposable". */
	exposeValue: string | undefined;
	/** The run's selection: `validateDevStart` refused targets that cannot be shared from it. */
	appNames: ReadonlySet<string>;
	serviceNames: ReadonlySet<string>;
	/** Those of `appNames` another run serves. */
	reusedAppNames: ReadonlySet<string>;
}

export interface DevTunnelCoordinator {
	/**
	 * Resolve `--expose` into the tunnels this run must open, inheriting public
	 * URLs from reused apps.
	 */
	planExpose(input: PlanExposeInput): Promise<void>;
	/** Open the planned tunnels, register them, and log the environment. */
	openOwnedTunnels(signal?: AbortSignal): Promise<void>;
	hasPendingTargets(): boolean;
	/** Whether a reused app's public URL is another run's tunnel. */
	inheritsPublicUrls(): boolean;
	/** Stop owned tunnels and withdraw the public URLs this run set. */
	stop(): Promise<void>;
}

/** `startTunnels` is given so tests can drive the expose flow without cloudflared. */
export function createTunnelCoordinator(
	env: AnyDevEnvironment,
	startTunnels: typeof startPublicTunnels,
	runSignal: AbortSignal,
): DevTunnelCoordinator {
	const combinedTunnelLogs: DevEnvironmentTunnelLog[] = [];
	const inheritedPublicUrls: Record<string, string> = {};
	let pendingTargets: PublicExposeTarget[] = [];
	let tunnels: PublicTunnel[] = [];
	// The URLs this run's tunnels set: closing them removes only these, never
	// a URL an app printed (`captures`) beside them.
	let openedPublicUrls: Record<string, string> = {};
	const openingController = new AbortController();
	let opening: Promise<void> | undefined;
	/** What the banner lists once the tunnels are open; undefined without `--expose`. */
	let selection: EnvironmentLogSelection | undefined;

	/**
	 * Mark the apps' public URLs that are tunnels on this run's entry: a run
	 * that reuses one of these apps inherits only those.
	 */
	async function recordTunnelUrls(
		tunnelUrls: readonly { name: string; publicUrl: string }[],
	): Promise<void> {
		if (tunnelUrls.length === 0) return;
		await patchCurrentRun(env, {
			apps: tunnelUrls.map(({ name, publicUrl }) => ({
				name,
				tunnelUrl: publicUrl,
			})),
		});
	}

	/** `env.setPublicUrls` replaces the map: keep what apps printed. */
	function addPublicUrls(urls: Record<string, string>): void {
		env.setPublicUrls({ ...env.publicUrls, ...urls });
	}

	async function inheritReusedPublicUrls(appNames: string[]): Promise<void> {
		if (appNames.length === 0) return;

		const reused = reusablePublicUrls(
			await findRunsByRoot(env.root),
			appNames,
			env.ports,
		);
		const names = reused.map((tunnel) => tunnel.name);
		for (const tunnel of reused) {
			inheritedPublicUrls[tunnel.name] = tunnel.publicUrl;
		}
		combinedTunnelLogs.push(...reused);
		await recordTunnelUrls(reused);

		if (reused.length > 0) {
			const plural = reused.length > 1 ? "s" : "";
			log.info(`ℹ Reusing public URL${plural} for: ${names.join(", ")}`);
		}

		const missing = appNames.filter((name) => !names.includes(name));
		if (missing.length > 0) {
			log.warn(`No reusable public URL found for: ${missing.join(", ")}`);
		}
	}

	async function planExpose(input: PlanExposeInput): Promise<void> {
		const { exposeValue, appNames, serviceNames, reusedAppNames } = input;
		const { targets } = resolveExposeTargets(env, exposeValue);
		const selected = targets.filter(({ kind, name }) =>
			(kind === "app" ? appNames : serviceNames).has(name),
		);

		await inheritReusedPublicUrls(
			selected
				.filter(({ kind, name }) => kind === "app" && reusedAppNames.has(name))
				.map((target) => target.name),
		);

		selection = {
			appNames: [...appNames],
			requiredServiceKeys: [...serviceNames],
		};
		addPublicUrls(inheritedPublicUrls);
		pendingTargets = selected.filter(
			({ kind, name }) =>
				kind === "service" || inheritedPublicUrls[name] === undefined,
		);
	}

	function openOwnedTunnels(signal?: AbortSignal): Promise<void> {
		// Shared while it is under way; a failed or cancelled open is
		// forgotten, its targets still pending, so the next call tries again.
		opening ??= performOpen(
			anySignal(openingController.signal, signal, runSignal),
		).catch((error: unknown) => {
			opening = undefined;
			throw error;
		});
		return opening;
	}

	async function performOpen(signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();
		if (pendingTargets.length === 0) {
			if (selection) {
				env.logInfo("Dev Environment", combinedTunnelLogs, selection);
			}
			return;
		}

		const started = await acquireChecked(
			signal,
			() => startTunnels(pendingTargets, { signal }),
			stopPublicTunnels,
		);
		tunnels = started;
		openedPublicUrls = Object.fromEntries(
			tunnels.map((tunnel) => [tunnel.name, tunnel.publicUrl] as const),
		);
		addPublicUrls(openedPublicUrls);
		await recordTunnelUrls(tunnels.filter((tunnel) => tunnel.kind === "app"));

		combinedTunnelLogs.push(...tunnels);
		env.logInfo("Dev Environment", combinedTunnelLogs, selection);
		pendingTargets = [];
	}

	async function stop(): Promise<void> {
		openingController.abort(new CancelledError("Tunnel startup stopped"));
		await opening?.catch(() => {});

		env.setPublicUrls(
			withoutPublicUrls(env.publicUrls as Record<string, string>, {
				...inheritedPublicUrls,
				...openedPublicUrls,
			}),
		);
		openedPublicUrls = {};

		const tunnelsToStop = tunnels;
		tunnels = [];
		if (tunnelsToStop.length > 0) {
			await stopPublicTunnels(tunnelsToStop);
		}
	}

	return {
		planExpose,
		openOwnedTunnels,
		hasPendingTargets: () => pendingTargets.length > 0,
		inheritsPublicUrls: () => Object.keys(inheritedPublicUrls).length > 0,
		stop,
	};
}

/**
 * The tunnel URLs live runs of this checkout record for apps this run
 * reuses. The run serving a reused app is the one whose tunnel reaches it,
 * and its entry is live only while that process (by pid and identity) is,
 * so a URL from a run that ended is never inherited. The port must match:
 * the URL reaches the app on the port it was opened for. A `publicUrl` that
 * is no tunnel's (one the app printed) belongs to that run's process.
 */
function reusablePublicUrls(
	runs: readonly RunEntry[],
	appNames: readonly string[],
	ports: Record<string, number>,
): DevEnvironmentTunnelLog[] {
	const rows = runs.flatMap((run) => run.apps);
	return appNames.flatMap((name) => {
		const port = ports[name];
		const publicUrl = rows.find(
			(row) =>
				row.name === name && row.port === port && row.tunnelUrl !== undefined,
		)?.tunnelUrl;
		if (publicUrl === undefined) return [];
		return [
			{
				kind: "app" as const,
				name,
				localUrl: `http://localhost:${port}`,
				publicUrl,
			},
		];
	});
}
