import { abortableSleep } from "../deadline";
import { isTcpPortOpen } from "../tcp-probe";
import {
	classifyPortOccupant,
	formatPortOwner,
	type PortOwner,
	snapshotOf,
} from "./port-owner";
import {
	type ListenerSnapshot,
	readListenerSnapshotAsync,
} from "./port-snapshot";
import { collectProcessTree } from "./signal-tree";

/**
 * Noticing an app that found its port taken and moved to the next one (Astro,
 * Vite without `strictPort`), which readiness would only time out on. Reported
 * only while something else holds the assigned port: a booting app may listen
 * on its inspector port first, and that alone is not drift.
 */

const DRIFT_POLL_MS = 1000;

export interface DriftTarget {
	name: string;
	pid: number;
	port: number;
}

export interface DriftProbe {
	/** Subset of `ports` that currently have a TCP listener. */
	openPorts(
		ports: readonly number[],
		signal: AbortSignal,
	): Promise<ReadonlySet<number>>;
	listeners(signal: AbortSignal): Promise<ListenerSnapshot>;
	/** Who holds the port, when nothing in `listeners` is ours. */
	foreignHolder(
		port: number,
		listeners: ListenerSnapshot,
		signal: AbortSignal,
	): Promise<PortOwner | null>;
	processTree(pid: number): number[];
}

/** Ports the app's process tree listens on, other than its assigned one. */
function driftedPorts(
	target: DriftTarget,
	listeners: ListenerSnapshot,
	tree: readonly number[],
): number[] {
	const members = new Set(tree);
	const ports: number[] = [];

	for (const [port, pids] of listeners.pidsByPort) {
		const isOtherPort = port !== target.port;
		if (isOtherPort && pids.some((pid) => members.has(pid))) {
			ports.push(port);
		}
	}

	return ports.sort((a, b) => a - b);
}

function formatDrift(
	target: DriftTarget,
	listening: number[],
	holder: PortOwner,
): string {
	const ports = listening.map((port) => `:${port}`).join(", ");
	return `${target.name} listens on ${ports}, not its assigned :${target.port}; ${formatPortOwner(target.port, holder)}. Run dev again to move to a free port block.`;
}

/** One pass: the first target that drifted, with the message naming it. */
export async function checkPortDrift(
	targets: readonly DriftTarget[],
	probe: DriftProbe,
	signal: AbortSignal,
): Promise<{ name: string; message: string } | undefined> {
	// Checked first, so an idle tick never walks `/proc/*/fd` or forks `lsof`.
	const open = await probe.openPorts(
		targets.map((target) => target.port),
		signal,
	);
	const occupied = targets.filter((target) => open.has(target.port));
	if (occupied.length === 0) return undefined;

	const listeners = await probe.listeners(signal);

	for (const target of occupied) {
		const holder = await probe.foreignHolder(target.port, listeners, signal);
		if (!holder) continue;

		const tree = probe.processTree(target.pid);
		// The app itself, found by a later read: its port, not a foreign one,
		// whatever path its working directory reads as (`/private/var` on macOS).
		if (
			holder.kind === "process" &&
			holder.pids.every((pid) => tree.includes(pid))
		) {
			continue;
		}

		const listening = driftedPorts(target, listeners, tree);
		if (listening.length > 0) {
			return {
				name: target.name,
				message: formatDrift(target, listening, holder),
			};
		}
	}

	return undefined;
}

function isListed(listeners: ListenerSnapshot, port: number): boolean {
	return (listeners.pidsByPort.get(port)?.length ?? 0) > 0;
}

async function isLoopbackPortOpen(
	port: number,
	signal: AbortSignal,
): Promise<boolean> {
	const [ipv4, ipv6] = await Promise.all([
		isTcpPortOpen(port, "127.0.0.1", 500, signal),
		isTcpPortOpen(port, "::1", 500, signal),
	]);
	return ipv4 || ipv6;
}

async function readOpenPorts(
	ports: readonly number[],
	signal: AbortSignal,
): Promise<ReadonlySet<number>> {
	const answers = await Promise.all(
		ports.map((port) => isLoopbackPortOpen(port, signal)),
	);
	return new Set(ports.filter((_, index) => answers[index]));
}

export function systemDriftProbe(options: {
	root: string;
	projectName: string;
}): DriftProbe {
	const probe: DriftProbe = {
		openPorts: readOpenPorts,
		listeners: (signal) => readListenerSnapshotAsync(signal),
		async foreignHolder(port, listeners, signal) {
			// Visible: ours (the app, or a server it detached) is no drift.
			const visibleForeign = (snapshot: ListenerSnapshot) => {
				const readings = { listeners: snapshot, containers: new Map() };
				const owner = snapshotOf(readings).owner(port);
				return classifyPortOccupant(owner, options) === "fail" ? owner : null;
			};
			if (isListed(listeners, port)) return visibleForeign(listeners);

			// Nothing listed, yet something answers: a holder `lsof` cannot show
			// this user. Connecting, never binding: a probe that bound the port
			// could itself push a booting app off it.
			if (!(await isTcpPortOpen(port, "127.0.0.1", 500, signal))) return null;

			// Or the app itself, binding its port after the snapshot was read (the
			// Firebase emulator UI does). Only a holder a fresh read still cannot
			// list, and that still answers, is unidentified.
			const fresh = await probe.listeners(signal);
			if (isListed(fresh, port)) return visibleForeign(fresh);
			return (await isTcpPortOpen(port, "127.0.0.1", 500, signal))
				? { kind: "unidentified" }
				: null;
		},
		processTree: collectProcessTree,
	};
	return probe;
}

/**
 * Poll until `signal` aborts, reporting each target that drifted. The
 * targets are read every pass, so one that is reported (and stops coming
 * up) drops out of the next. A pass that fails is skipped.
 */
export async function watchPortDrift(
	targets: () => readonly DriftTarget[],
	probe: DriftProbe,
	signal: AbortSignal,
	onDrift: (name: string, message: string) => void,
): Promise<void> {
	while (!signal.aborted) {
		try {
			await abortableSleep(DRIFT_POLL_MS, signal);
			const drift = await checkPortDrift(targets(), probe, signal);
			if (drift && !signal.aborted) onDrift(drift.name, drift.message);
		} catch {
			// Aborted, or the listeners could not be read this time.
		}
	}
}
