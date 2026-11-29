import { startTimer } from "hanzio";
import type { RunSeedEntry } from "../core/run-registry";
import type { SeedOutcome } from "../types";

/**
 * The seeds a run runs beside or after its apps: one at a time, each
 * recorded on the run's entry, because with `seed.beforeApps: false` every
 * app reads ready while the seed still fills their data.
 */

export interface SeedRunsOptions {
	/** `seed.command`, as `status` shows it. */
	command: string;
	/** The seed runner (`runSeedIfNeeded` through the run's output). */
	run(signal: AbortSignal, force: boolean): Promise<SeedOutcome>;
	/** The seed's state on the run's entry. Never awaited. */
	record(seed: RunSeedEntry): Promise<void>;
}

export interface SeedRuns {
	/** The run's own seed: recorded, and never beside another. */
	run(signal: AbortSignal, force: boolean): Promise<SeedOutcome>;
}

export function createSeedRuns(options: SeedRunsOptions): SeedRuns {
	let chain: Promise<unknown> = Promise.resolve();

	async function runOnce(
		signal: AbortSignal,
		force: boolean,
	): Promise<SeedOutcome> {
		const base = {
			command: options.command,
			startedAt: new Date().toISOString(),
		};
		void options.record({ ...base, status: "running" });

		const elapsed = startTimer();
		try {
			const outcome = await options.run(signal, force);
			const status =
				outcome.status === "not-configured" ? "not-needed" : outcome.status;
			void options.record({ ...base, status, durationMs: elapsed() });
			return outcome;
		} catch (error) {
			void options.record({ ...base, status: "failed", durationMs: elapsed() });
			throw error;
		}
	}

	function enqueue<T>(work: () => Promise<T>): Promise<T> {
		const done = chain.then(work);
		chain = done.catch(() => {});
		return done;
	}

	return {
		run: (signal, force) => enqueue(() => runOnce(signal, force)),
	};
}
