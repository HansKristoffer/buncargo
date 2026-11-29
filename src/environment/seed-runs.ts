import { getErrorMessage, startTimer } from "hanzio";
import type { AppLife } from "../core/process/app-lifecycle";
import type { RunSeedEntry } from "../core/run-registry";
import type { ResolvedApp, SeedOutcome } from "../types";
import type { PreparedSeed } from "./pipeline";

type AppPhase = AppLife["phase"];

/**
 * A supervised run's seed after its apps (`seed.afterApps`): the run's own
 * seed, and a rerun each time an app in `seed.afterApps` whose data lives
 * only in memory (`ephemeralData`) comes back from a restart, since the
 * restart emptied it. One seed at a time; a rerun asked for while one runs
 * runs once after it.
 */

/**
 * The apps whose restart reruns the seed: in `seed.afterApps` and
 * `ephemeralData`. None for a run that does not seed after its apps
 * (`--no-seed`, no `afterApps`, or their apps not selected).
 */
export function reseedingApps(
	seed: PreparedSeed,
	apps: Readonly<Record<string, Pick<ResolvedApp, "ephemeralData">>>,
): string[] {
	if (seed.kind !== "after-apps") return [];
	return seed.apps.filter((name) => apps[name]?.ephemeralData === true);
}

/**
 * Whether this step of an app's life is a restart of it becoming ready: ready
 * again after the run already saw it ready once. Its first readiness is the
 * run's own seed's to follow.
 */
export function isReadyAgain(step: {
	phase: AppPhase;
	previous: AppPhase;
	readyBefore: boolean;
}): boolean {
	const becameReady = step.phase === "ready" && step.previous !== "ready";
	return becameReady && step.readyBefore;
}

export interface SeedRunsOptions {
	/** `seed.command`, as `status` shows it. */
	command: string;
	/** The seed runner (`runSeedIfNeeded` through the run's output). */
	run(signal: AbortSignal, force: boolean): Promise<SeedOutcome>;
	/** The seed's state on the run's entry. Never awaited. */
	record(seed: RunSeedEntry): Promise<void>;
	/** See {@link reseedingApps}. */
	reseeding: ReadonlySet<string>;
	/**
	 * Aborted as the session's teardown begins: a rerun asked for after it
	 * does not run, and one running stops without counting as failed.
	 */
	signal: AbortSignal;
	/** Say a rerun began or failed, in the run's output. */
	announce(text: string, level?: "warn"): void;
}

export interface SeedRuns {
	/** The run's own seed: recorded, and in line with the reruns. */
	run(signal: AbortSignal, force: boolean): Promise<SeedOutcome>;
	/** Follow each app's life, rerunning the seed after a restart of a reseeding app. */
	onAppPhase(name: string, phase: AppPhase, previous: AppPhase): void;
	/** Settles once every seed asked for so far has ended. */
	idle(): Promise<void>;
}

export function createSeedRuns(options: SeedRunsOptions): SeedRuns {
	let chain: Promise<unknown> = Promise.resolve();
	// A rerun that has not begun yet: another restart joins it.
	let queued: { apps: Set<string> } | undefined;
	const readyOnce = new Set<string>();

	async function runOnce(
		signal: AbortSignal,
		force: boolean,
		rerunAfter?: readonly string[],
	): Promise<SeedOutcome> {
		const startedAt = new Date().toISOString();
		const base = {
			command: options.command,
			startedAt,
			...(rerunAfter ? { rerunAfter: [...rerunAfter] } : {}),
		};
		void options.record({ ...base, status: "running" });

		// A seed the run's end stopped did not fail: its end is not recorded,
		// and the entry goes with the run.
		const elapsed = startTimer();
		try {
			const outcome = await options.run(signal, force);
			const status =
				outcome.status === "not-configured" ? "not-needed" : outcome.status;
			if (!signal.aborted) {
				void options.record({ ...base, status, durationMs: elapsed() });
			}
			return outcome;
		} catch (error) {
			if (!signal.aborted) {
				void options.record({
					...base,
					status: "failed",
					durationMs: elapsed(),
				});
			}
			throw error;
		}
	}

	function enqueue<T>(work: () => Promise<T>): Promise<T> {
		const done = chain.then(work);
		chain = done.catch(() => {});
		return done;
	}

	function rerun(app: string): void {
		if (queued) {
			queued.apps.add(app);
			return;
		}

		const next = { apps: new Set([app]) };
		queued = next;
		void enqueue(async () => {
			queued = undefined;
			if (options.signal.aborted) return;

			const apps = [...next.apps];
			const restarted = apps.join(", ");
			options.announce(
				`Rerunning the seed (${options.command}): ${restarted} restarted and keeps its data only in memory`,
			);
			try {
				const outcome = await runOnce(options.signal, true, apps);
				// Stopped by the run's end, which kills the seed: not a failure.
				if (options.signal.aborted) return;
				if (outcome.status === "failed") {
					options.announce(
						`The seed rerun after ${restarted} restarted failed; its output is in the seed log (buncargo logs seed)`,
						"warn",
					);
				}
			} catch (error) {
				if (options.signal.aborted) return;
				options.announce(
					`The seed rerun after ${restarted} restarted failed: ${getErrorMessage(error)}`,
					"warn",
				);
			}
		});
	}

	return {
		run: (signal, force) => enqueue(() => runOnce(signal, force)),
		onAppPhase(name, phase, previous) {
			const readyBefore = readyOnce.has(name);
			if (phase === "ready") readyOnce.add(name);
			if (!options.reseeding.has(name)) return;
			if (isReadyAgain({ phase, previous, readyBefore })) rerun(name);
		},
		idle: () => chain.then(() => {}),
	};
}
