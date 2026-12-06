import { abortableSleep } from "../deadline";
import { readProcessIdentitiesAsync } from "../process-identity";
import { isProcessAlive } from "./lifecycle";
import { collectProcessTree } from "./signal-tree";

/**
 * The processes an app started, wherever they went: an app's own process
 * group is what stopping it signals, and a CLI that spawns its workers
 * `detached` (the Firebase emulators' JVMs) puts them in groups of their own,
 * which outlive it holding their ports. Once their parent is gone they are
 * the init process's, and nothing links them to the app any more, so they
 * are recorded while it still runs, by pid and birth identity, and whatever
 * of them is left once the app is down is stopped too.
 */
export interface DescendantDeps {
	tree(pid: number): number[];
	identities(pids: readonly number[]): Promise<Map<number, string>>;
	alive(pid: number): boolean;
	kill(pid: number, signal: NodeJS.Signals): void;
	sleep(ms: number): Promise<void>;
	now(): number;
}

const systemDeps: DescendantDeps = {
	tree: collectProcessTree,
	identities: (pids) => readProcessIdentitiesAsync(pids),
	alive: isProcessAlive,
	kill: (pid, signal) => process.kill(pid, signal),
	sleep: (ms) => abortableSleep(ms),
	now: () => performance.now(),
};

/** How long survivors get between SIGTERM and SIGKILL. */
const SURVIVOR_GRACE_MS = 2000;
const SURVIVOR_POLL_MS = 50;
/** How long a SIGKILLed survivor gets to be gone. */
const SURVIVOR_KILL_WAIT_MS = 1000;
/** The longest {@link Descendants.stopSurvivors} takes. */
export const SURVIVOR_STOP_MS = SURVIVOR_GRACE_MS + SURVIVOR_KILL_WAIT_MS;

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

	/**
	 * Stop every recorded process that still runs as itself: SIGTERM, then
	 * SIGKILL after a short grace. A pid now naming another process (its
	 * identity changed) is left alone. Returns the pids it signalled.
	 */
	async stopSurvivors(): Promise<number[]> {
		const survivors = await this.survivors();
		if (survivors.length === 0) return [];

		this.signal(survivors, "SIGTERM");
		if (await this.waitGone(survivors, SURVIVOR_GRACE_MS)) return survivors;

		// Awaited too: a killed process holds its ports until it is gone, and
		// a `dev` started straight after `stop` found the emulator UI's.
		const left = await this.survivors();
		this.signal(left, "SIGKILL");
		await this.waitGone(left, SURVIVOR_KILL_WAIT_MS);
		return survivors;
	}

	/** Whether every one of `pids` was gone within `ms`. */
	private async waitGone(
		pids: readonly number[],
		ms: number,
	): Promise<boolean> {
		const deadline = this.deps.now() + ms;
		for (;;) {
			if (!pids.some((pid) => this.deps.alive(pid))) return true;
			if (this.deps.now() >= deadline) return false;
			await this.deps.sleep(SURVIVOR_POLL_MS);
		}
	}

	private async survivors(): Promise<number[]> {
		const candidates = [...this.known.keys()].filter((pid) =>
			this.deps.alive(pid),
		);
		if (candidates.length === 0) return [];

		const identities = await this.deps.identities(candidates);
		return candidates.filter(
			(pid) => identities.get(pid) === this.known.get(pid),
		);
	}

	private signal(pids: readonly number[], signal: NodeJS.Signals): void {
		for (const pid of pids) {
			try {
				this.deps.kill(pid, signal);
			} catch {
				// Gone meanwhile, or not ours to signal after all.
			}
		}
	}
}
