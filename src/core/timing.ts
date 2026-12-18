import { AsyncLocalStorage } from "node:async_hooks";
import { MONOTONIC_CLOCK } from "./clock";
import { withStartupMetrics } from "./startup-metrics";
import { formatSection } from "./style";

/**
 * Where a `buncargo dev` spent its time through app readiness.
 *
 * Off unless asked for. Startup cost is paid on every run in every worktree, so
 * a regression has to be visible without a profiler, and reportable by whoever
 * (or whatever) runs the command.
 */

interface StartupPhase {
	name: string;
	durationMs: number;
	/** Enclosing phase name when recorded inside another measured phase. */
	parent?: string;
}

/** A finished startup breakdown, as `--timing-json` prints it (without its `type`). */
export interface StartupTiming {
	totalMs: number;
	phases: StartupPhase[];
	counters: Record<string, number>;
}

export interface PhaseTimer {
	/**
	 * Run `operation` with this timer and its metric counters scoped to the
	 * current async context so concurrent runs never bleed counters.
	 */
	run<T>(operation: () => T): T;
	/** Time `operation`, recording it under `name`. */
	measure<T>(name: string, operation: () => Promise<T>): Promise<T>;
	/** Time a synchronous step. */
	measureSync<T>(name: string, operation: () => T): T;
	/** Record a phase whose duration was measured elsewhere. */
	record(name: string, durationMs: number): void;
	/** Completed phases, in the order they finished. */
	phases(): ReadonlyArray<StartupPhase>;
	/** Milliseconds since the timer was created. */
	elapsedMs(): number;
	/** Print the report, or nothing when timing is off. */
	report(): void;
	/** The breakdown {@link report} printed; undefined before it, or when timing is off. */
	reported(): StartupTiming | undefined;
}

const activeTimer = new AsyncLocalStorage<PhaseTimer>();
const activeParentPhase = new AsyncLocalStorage<string>();

/** Time `operation` against the enclosing {@link PhaseTimer.run} timer, if any. */
export function withPhase<T>(
	name: string,
	operation: () => Promise<T>,
): Promise<T> {
	const timer = activeTimer.getStore();
	return timer ? timer.measure(name, operation) : operation();
}

/** A timer that records nothing, so callers never branch on whether it is on. */
export function createNoopPhaseTimer(): PhaseTimer {
	return {
		run: (operation) => operation(),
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
	const now = deps.now ?? MONOTONIC_CLOCK.now;
	const log = deps.log ?? ((message: string) => console.log(message));
	const startedAt = deps.startedAt ?? now();
	let reported: StartupTiming | undefined;

	const counters: Record<string, number> = {};
	const recordCounter = (name: string, amount: number) => {
		if (reported) return;
		counters[name] = (counters[name] ?? 0) + amount;
	};

	const recorded: StartupPhase[] = [];

	function record(name: string, durationMs: number, parent?: string): void {
		const previous =
			name === "secrets"
				? recorded.find((phase) => phase.name === name)
				: undefined;
		if (previous) {
			previous.durationMs += Math.round(durationMs);
			return;
		}
		recorded.push(
			parent
				? { name, durationMs: Math.round(durationMs), parent }
				: { name, durationMs: Math.round(durationMs) },
		);
	}

	const timer: PhaseTimer = {
		run(operation) {
			return withStartupMetrics(recordCounter, () =>
				activeTimer.run(timer, operation),
			);
		},
		async measure(name, operation) {
			const parent = activeParentPhase.getStore();
			const start = now();
			try {
				return await withStartupMetrics(recordCounter, () =>
					activeParentPhase.run(name, operation),
				);
			} finally {
				// Recorded even when the phase threw: a run that failed slowly is
				// exactly the one worth seeing a breakdown for.
				record(name, now() - start, parent);
			}
		},
		measureSync(name, operation) {
			const parent = activeParentPhase.getStore();
			const start = now();
			try {
				return withStartupMetrics(recordCounter, () =>
					activeParentPhase.run(name, operation),
				);
			} finally {
				record(name, now() - start, parent);
			}
		},
		record: (name, durationMs) =>
			record(name, durationMs, activeParentPhase.getStore()),
		phases: () => recorded,
		elapsedMs: () => now() - startedAt,
		report() {
			if (reported) return;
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

	return timer;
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

	const label = (phase: StartupPhase) =>
		phase.parent ? `${phase.parent} > ${phase.name}` : phase.name;
	const width = timing.phases.reduce(
		(widest, phase) => Math.max(widest, label(phase).length),
		5,
	);
	const row = (name: string, ms: number) =>
		`  ${name.padEnd(width)}  ${String(ms).padStart(6)}ms`;
	return [
		"",
		formatSection("Startup"),
		...timing.phases.map((phase) => row(label(phase), phase.durationMs)),
		row("total", timing.totalMs),
		...Object.entries(timing.counters).map(
			([name, amount]) => `  ${name}: ${Math.round(amount)}`,
		),
		"",
	];
}
