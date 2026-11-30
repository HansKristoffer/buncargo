import type { AppStopAgain } from "../../types";
import { createMilestoneScanner } from "./milestones";

/** How long the clean shutdown gets after the line, unless `afterMs` says. */
const DEFAULT_STOP_AGAIN_MS = 2000;

/** The process the second signal is for, as `spawnManagedApp` returns it. */
export interface StopAgainTarget {
	readonly pid?: number;
	readonly exitCode: number | null;
	readonly signalCode: NodeJS.Signals | null;
}

export interface StopAgainDeps {
	/** Signal the process group `pid` leads. */
	kill(pid: number, signal: NodeJS.Signals): void;
	setTimer(callback: () => void, ms: number): void;
}

const systemDeps: StopAgainDeps = {
	kill: (pid, signal) => process.kill(-pid, signal),
	setTimer: (callback, ms) => {
		// Never what keeps a `dev` process alive.
		setTimeout(callback, ms).unref();
	},
};

/**
 * `AppConfig.stopAgain` for one process: wraps its output callback, and once
 * a complete line matches, sends its group SIGTERM again `afterMs` later if
 * the process still runs. One per spawn, and at most one second signal: the
 * process that spawned the app reads its output to the end, so this holds
 * whoever sent the first signal. `onSent` says it happened.
 */
export function watchForStopAgain(
	config: AppStopAgain | undefined,
	target: () => StopAgainTarget | undefined,
	onText: ((text: string) => void) | undefined,
	onSent: (afterMs: number) => void,
	deps: StopAgainDeps = systemDeps,
): ((text: string) => void) | undefined {
	if (!config) return onText;

	const afterMs = config.afterMs ?? DEFAULT_STOP_AGAIN_MS;
	const scanner = createMilestoneScanner([
		{ pattern: config.pattern, text: "stopping" },
	]);
	let armed = false;

	const fire = () => {
		const child = target();
		const running =
			child?.pid !== undefined &&
			child.exitCode === null &&
			child.signalCode === null;
		if (!running || child.pid === undefined) return;
		try {
			deps.kill(child.pid, "SIGTERM");
		} catch {
			// Gone meanwhile: nothing left to stop again.
			return;
		}
		onSent(afterMs);
	};

	return (text) => {
		onText?.(text);
		if (armed || scanner.push(text).length === 0) return;
		armed = true;
		deps.setTimer(fire, afterMs);
	};
}
