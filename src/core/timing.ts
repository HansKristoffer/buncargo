import { observeStartupMetrics } from "./startup-metrics";
import { formatSection } from "./style";

/**
 * Where a `buncargo dev` spent its time through app readiness.
 *
 * Off unless asked for. The point is that startup cost is paid on every run, in
 * every worktree, many times a day, so a regression in it has to be visible
 * without reaching for a profiler, and reportable by whoever (or whatever) is
 * running the command.
 */

/** A finished startup breakdown, as `--timing-json` prints it (without its `type`). */
export interface StartupTiming {
	totalMs: number;
	phases: Array<{ name: string; durationMs: number }>;
	counters: Record<string, number>;
}

export interface PhaseTimer {
	/** Time `operation`, recording it under `name`. */
	measure<T>(name: string, operation: () => Promise<T>): Promise<T>;
	/** Time a synchronous step. */
	measureSync<T>(name: string, operation: () => T): T;
	/** Record a phase whose duration was measured elsewhere. */
	record(name: string, durationMs: number): void;
	/** Completed phases, in the order they finished. */
	phases(): ReadonlyArray<{ name: string; durationMs: number }>;
	/** Milliseconds since the timer was created. */
	elapsedMs(): number;
	/** Print the report, or nothing when timing is off. */
	report(): void;
	/** The breakdown {@link report} printed; undefined before it, or when timing is off. */
	reported(): StartupTiming | undefined;
}

/** A timer that records nothing, so callers never branch on whether it is on. */
export function createNoopPhaseTimer(): PhaseTimer {
	return {
		measure: (_name, operation) => operation(),
		measureSync: (_name, operation) => operation(),
		record: () => {},
		phases: () => [],
		elapsedMs: () => 0,
		report: () => {},
		reported: () => undefined,
	};
}

export function createPhaseTimer(
	deps: {
		now?: () => number;
		log?: (message: string) => void;
		startedAt?: number;
		json?: boolean;
	} = {},
): PhaseTimer {
	const now = deps.now ?? (() => performance.now());
	const log = deps.log ?? ((message: string) => console.log(message));
	const startedAt = deps.startedAt ?? now();
	let reported: StartupTiming | undefined;

	const counters: Record<string, number> = {};
	const stopObserving = observeStartupMetrics((name, amount) => {
		counters[name] = (counters[name] ?? 0) + amount;
	});

	const recorded: Array<{ name: string; durationMs: number }> = [];

	function record(name: string, durationMs: number): void {
		const previous =
			name === "secrets"
				? recorded.find((phase) => phase.name === name)
				: undefined;
		if (previous) previous.durationMs += Math.round(durationMs);
		else recorded.push({ name, durationMs: Math.round(durationMs) });
	}

	return {
		async measure(name, operation) {
			const start = now();
			try {
				return await operation();
			} finally {
				// Recorded even when the phase threw: a run that failed slowly is
				// exactly the one worth seeing a breakdown for.
				record(name, now() - start);
			}
		},
		measureSync(name, operation) {
			const start = now();
			try {
				return operation();
			} finally {
				record(name, now() - start);
			}
		},
		record,
		phases: () => recorded,
		elapsedMs: () => now() - startedAt,
		report() {
			if (reported) return;
			stopObserving();
			reported = {
				totalMs: Math.round(now() - startedAt),
				phases: recorded,
				counters,
			};
			for (const line of formatStartupTiming(reported, deps.json === true)) {
				log(line);
			}
		},
		reported: () => reported,
	};
}

/**
 * The lines of a breakdown: one `buncargo.startup` JSON line for `json`, else
 * the `Startup` section `--timing` prints.
 */
export function formatStartupTiming(
	timing: StartupTiming,
	json: boolean,
): string[] {
	if (json) {
		return [JSON.stringify({ type: "buncargo.startup", ...timing })];
	}

	const width = timing.phases.reduce(
		(widest, phase) => Math.max(widest, phase.name.length),
		5,
	);
	const row = (name: string, ms: number) =>
		`  ${name.padEnd(width)}  ${String(ms).padStart(6)}ms`;
	return [
		"",
		formatSection("Startup"),
		...timing.phases.map((phase) => row(phase.name, phase.durationMs)),
		row("total", timing.totalMs),
		...Object.entries(timing.counters).map(
			([name, amount]) => `  ${name}: ${Math.round(amount)}`,
		),
		"",
	];
}
