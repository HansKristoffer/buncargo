import { type Clock, MONOTONIC_CLOCK } from "../clock";
import { pollWith } from "../deadline";
import { readProcessIdentitiesAsync } from "../process-identity";
import { isProcessAlive } from "./lifecycle";
import { collectProcessTree } from "./signal-tree";

export interface DescendantDeps {
	tree(pid: number): number[];
	identities(pids: readonly number[]): Promise<Map<number, string>>;
	alive(pid: number): boolean;
	kill(pid: number, signal: NodeJS.Signals): void;
	clock: Clock;
}

const systemDeps: DescendantDeps = {
	tree: collectProcessTree,
	identities: (pids) => readProcessIdentitiesAsync(pids),
	alive: isProcessAlive,
	kill: (pid, signal) => process.kill(pid, signal),
	clock: MONOTONIC_CLOCK,
};

/** How long survivors get between SIGTERM and SIGKILL. */
const SURVIVOR_GRACE_MS = 2000;
const SURVIVOR_POLL_MS = 50;
/** How long a SIGKILLed survivor gets to be gone. */
const SURVIVOR_KILL_WAIT_MS = 1000;
/** The longest {@link Descendants.stopSurvivors} takes. */
export const SURVIVOR_STOP_MS = SURVIVOR_GRACE_MS + SURVIVOR_KILL_WAIT_MS;

/**
 * The processes an app started in groups of their own (the Firebase emulators'
 * JVMs), which outlive it holding their ports. Once their parent is gone
 * nothing links them to the app, so they are recorded while it still runs, by
 * pid and birth identity.
 */
export class Descendants {
	private readonly known = new Map<number, string>();

	constructor(
		private readonly root: number,
		private readonly deps: DescendantDeps = systemDeps,
	) {}

	/** Record the app's processes as they are now. Cheap enough to repeat while it stops. */
	async record(): Promise<void> {
		const pids = this.deps
			.tree(this.root)
			.filter((pid) => pid !== this.root && !this.known.has(pid));
		if (pids.length === 0) return;

		const identities = await this.deps.identities(pids);
		for (const [pid, identity] of identities) this.known.set(pid, identity);
	}

	/** {@link stopRecorded} for what is left of them. */
	stopSurvivors(): Promise<void> {
		return stopRecorded(this.known, { deps: this.deps });
	}
}

/**
 * Stop every process in `known` (pid to birth identity) that still runs as
 * itself: SIGTERM, then SIGKILL after `graceMs`. A pid now naming another
 * process is left alone.
 */
export async function stopRecorded(
	known: ReadonlyMap<number, string>,
	{
		graceMs = SURVIVOR_GRACE_MS,
		signal,
		deps = systemDeps,
	}: { graceMs?: number; signal?: AbortSignal; deps?: DescendantDeps },
): Promise<void> {
	const survivors = async () => {
		const candidates = [...known.keys()].filter((pid) => deps.alive(pid));
		if (candidates.length === 0) return [];

		const identities = await deps.identities(candidates);
		return candidates.filter((pid) => identities.get(pid) === known.get(pid));
	};
	/** Signal `pids`, and whether every one was gone within `timeoutMs`. */
	const stop = async (
		pids: readonly number[],
		name: NodeJS.Signals,
		timeoutMs: number,
	) => {
		for (const pid of pids) {
			try {
				deps.kill(pid, name);
			} catch {
				// Gone meanwhile, or not ours to signal after all.
			}
		}
		const areGone = () => !pids.some((pid) => deps.alive(pid));
		return pollWith(deps.clock, areGone, {
			timeoutMs,
			intervalMs: SURVIVOR_POLL_MS,
			signal,
		});
	};

	if (await stop(await survivors(), "SIGTERM", graceMs)) return;

	// Awaited too: a killed process holds its ports until it is gone, so
	// a `dev` started straight after `stop` would find them taken.
	await stop(await survivors(), "SIGKILL", SURVIVOR_KILL_WAIT_MS);
}
