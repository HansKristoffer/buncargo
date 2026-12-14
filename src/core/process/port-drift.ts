import { abortableSleep } from "../deadline";
import { isTcpPortOpen } from "../tcp-probe";
import {
	classifyPortOccupant,
	collectProcessTree,
	createPortOwnerSnapshot,
	formatPortOwner,
	type PortOwner,
} from "./port-owner";
import {
	type ListenerSnapshot,
	readListenerSnapshotAsync,
} from "./port-snapshot";

/**
 * Noticing an app that came up on a port other than the one it was given.
 *
 * A framework that finds its port taken (Astro, Vite without `strictPort`)
 * prints "trying another one" and listens on the next port, while readiness
 * keeps asking the assigned one until it times out a minute later, and then
 * fails a run whose other apps were fine. This turns that minute into one
 * named error.
 *
 * It only reports when the assigned port is held by something that is not the
 * app: an app still booting may listen on its inspector port before its server
 * port, and that alone is not drift.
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
export function driftedPorts(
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
	if (targets.length === 0) return undefined;

	// Drift only exists while something holds a target's assigned port. Pre-check
	// the asked ports cheaply so idle boot ticks do not walk `/proc/*/fd` or fork
	// an unfiltered `lsof`.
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
	const results = await Promise.all(
		ports.map(async (port) =>
			(await isLoopbackPortOpen(port, signal)) ? port : undefined,
		),
	);
	const open = new Set<number>();
	for (const port of results) {
		if (port !== undefined) open.add(port);
	}
	return open;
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
				const owner = createPortOwnerSnapshot({
					listeners: snapshot,
					containers: new Map(),
					ports: [port],
				}).owner(port);
				return classifyPortOccupant(owner, options) === "fail" ? owner : null;
			};
			if (isListed(listeners, port)) return visibleForeign(listeners);

			// Nothing listed, yet something answers: a holder `lsof` cannot show
			// this user. Connecting, never binding: a probe that bound the port
			// could itself push a booting app off it.
			if (!(await isTcpPortOpen(port, "127.0.0.1", 500, signal))) return null;

			// Or the app itself, binding its port after the snapshot was read: the
			// Firebase emulator UI comes up after the emulators' own ports, and a
			// loaded machine's `lsof` takes long enough to miss it. Only a holder
			// a fresh read still cannot list, and that still answers, is
			// unidentified: one that exited meanwhile is nobody's.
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
