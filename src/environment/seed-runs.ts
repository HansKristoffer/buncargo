import { anySignal, getErrorMessage, startTimer } from "hanzio";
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
 *
 * An app the seed needs (`seed.afterApps` and what they start after) that
 * goes down under a running seed (a restart, `buncargo stop <app>`)
 * interrupts it: buncargo stops that seed, which never counts as failed, and
 * runs it again, forced, once those apps are all ready again. One that
 * failed (crashed, or its restart never came up) fails the seed instead, as
 * running it against that app would.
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
 * The apps a running seed needs up: `seed.afterApps` and, transitively, the
 * apps they start after. None for a run that does not seed after its apps.
 */
export function seedPrerequisites(
	seed: PreparedSeed,
	apps: Readonly<Record<string, Pick<ResolvedApp, "startAfter">>>,
): string[] {
	if (seed.kind !== "after-apps") return [];
	const needed = new Set<string>();
	const visit = (name: string) => {
		if (needed.has(name)) return;
		needed.add(name);
		for (const before of apps[name]?.startAfter ?? []) visit(before);
	};
	for (const name of seed.apps) visit(name);
	return [...needed];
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
	/** See {@link seedPrerequisites}. */
	needs: ReadonlySet<string>;
	/**
	 * Aborted as the session's teardown begins: a rerun asked for after it
	 * does not run, and one running stops without counting as failed.
	 */
	signal: AbortSignal;
	/** Say a rerun began, waits or failed, in the run's output. */
	announce(text: string, level?: "warn"): void;
}

export interface SeedRuns {
	/** The run's own seed: recorded, and in line with the reruns. */
	run(signal: AbortSignal, force: boolean): Promise<SeedOutcome>;
	/**
	 * Follow each app's life (`failed`: down with a failed verdict): stop a
	 * running seed an app it needs went down under, and rerun the seed after
	 * a restart of a reseeding app.
	 */
	onAppPhase(
		name: string,
		phase: AppPhase,
		previous: AppPhase,
		failed?: boolean,
	): void;
	/**
	 * Whether the seed runs (again) after the restart of `app` that just
	 * began: a reseeding app, one that stopped a running seed, or one the
	 * run's own seed, not yet begun, waits on. Asked once the restart
	 * replaced its process.
	 */
	rerunsAfterRestart(app: string): boolean;
	/** Settles once every seed asked for so far has ended. */
	idle(): Promise<void>;
}

/** An app the seed needs failed: the seed fails without running (again). */
class NeededAppFailed extends Error {}

export function createSeedRuns(options: SeedRunsOptions): SeedRuns {
	const { needs } = options;
	let chain: Promise<unknown> = Promise.resolve();
	// A rerun that has not begun yet: another restart joins it.
	let queued: { apps: Set<string> } | undefined;
	const readyOnce = new Set<string>();
	// Apps the seed needs that were ready once and are not now, and of
	// those the ones that failed rather than stopped or restarting.
	const down = new Set<string>();
	const failed = new Set<string>();
	let changed = Promise.withResolvers<void>();
	// The seed running or about to run again: the apps that stopped it, and
	// those that stopped its current attempt.
	let current:
		| {
				stoppedBy: Set<string>;
				stoppedAttempt: Set<string>;
				attempt?: AbortController;
		  }
		| undefined;
	// Apps whose last time going down stopped a seed.
	const stoppedSeed = new Set<string>();
	let ownSeedBegan = false;

	/** Until every app the seed needs is ready, one of them failed, or `signal` ends. */
	async function untilUp(signal: AbortSignal): Promise<void> {
		while (down.size > 0 && failed.size === 0 && !signal.aborted) {
			const aborted = Promise.withResolvers<void>();
			const onAbort = () => aborted.resolve();
			signal.addEventListener("abort", onAbort, { once: true });
			try {
				await Promise.race([changed.promise, aborted.promise]);
			} finally {
				signal.removeEventListener("abort", onAbort);
			}
		}
	}

	/** Running the seed against an app that failed fails it, as it always did. */
	function throwIfFailed(): void {
		const [app] = [...failed].filter((name) => down.has(name));
		if (app === undefined) return;
		throw new NeededAppFailed(
			`${app} failed, so the seed cannot run against it (buncargo logs ${app}; buncargo restart ${app} starts it again)`,
		);
	}

	const waitsFor = (apps: readonly string[]) => {
		const list = apps.join(", ");
		const verb = apps.length > 1 ? "are" : "is";
		return `It runs again once ${list} ${verb} ready (a stopped app starts again with buncargo restart <app>)`;
	};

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

		// A seed the run's end, or an app going down under it, stopped did not
		// fail: its end is not recorded.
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

	/**
	 * One seed, run again until no app it needs goes down under it: each time
	 * once they are all ready, forced (an interrupted seed left half its data).
	 */
	async function runToEnd(
		signal: AbortSignal,
		force: boolean,
		rerunAfter?: readonly string[],
	): Promise<SeedOutcome> {
		const flight = {
			stoppedBy: new Set<string>(rerunAfter),
			stoppedAttempt: new Set<string>(),
		};
		const seed: typeof current = flight;
		current = seed;
		try {
			for (let first = true; ; first = false) {
				throwIfFailed();
				if (down.size > 0 && !signal.aborted) {
					// Covered by this seed: it runs once they are back.
					for (const app of down) flight.stoppedBy.add(app);
					if (first) {
						options.announce(
							`The seed (${options.command}) waits for ${[...down].join(", ")}. ${waitsFor([...down])}`,
						);
					}
					await untilUp(signal);
				}
				signal.throwIfAborted();
				throwIfFailed();

				const attempt = new AbortController();
				seed.attempt = attempt;
				flight.stoppedAttempt.clear();
				const after =
					flight.stoppedBy.size > 0 ? [...flight.stoppedBy] : undefined;
				try {
					const outcome = await runOnce(
						anySignal(signal, attempt.signal),
						force,
						after,
					);
					if (!attempt.signal.aborted || signal.aborted) return outcome;
				} catch (error) {
					if (!attempt.signal.aborted || signal.aborted) throw error;
				}

				force = true;
				throwIfFailed();
				const stopped = [...flight.stoppedAttempt];
				options.announce(
					`Stopped the seed (${options.command}): ${stopped.join(", ")} went down under it. ${waitsFor(stopped)}`,
				);
			}
		} catch (error) {
			if (error instanceof NeededAppFailed) {
				const stoppedBy = [...flight.stoppedBy];
				void options.record({
					command: options.command,
					startedAt: new Date().toISOString(),
					...(stoppedBy.length > 0 ? { rerunAfter: stoppedBy } : {}),
					status: "failed",
					durationMs: 0,
				});
			}
			throw error;
		} finally {
			if (current === seed) current = undefined;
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
				const outcome = await runToEnd(options.signal, true, apps);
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

	/** An app the seed needs went down, failed, or came back up. */
	function trackNeeded(
		name: string,
		phase: AppPhase,
		readyBefore: boolean,
		hasFailed: boolean,
	) {
		const wasDown = down.has(name);
		if (phase === "ready") {
			down.delete(name);
			failed.delete(name);
		} else if (readyBefore) {
			down.add(name);
			if (hasFailed) failed.add(name);
			else failed.delete(name);
		}
		changed.resolve();
		changed = Promise.withResolvers<void>();
		if (phase === "ready" || !readyBefore) return;

		if (hasFailed) current?.attempt?.abort(new Error(`${name} failed`));
		if (wasDown) return;
		if (!current) {
			stoppedSeed.delete(name);
			return;
		}
		stoppedSeed.add(name);
		current.stoppedBy.add(name);
		current.stoppedAttempt.add(name);
		current.attempt?.abort(
			new Error(`${name} went down under the seed; it runs again`),
		);
	}

	return {
		run: (signal, force) =>
			enqueue(() => {
				ownSeedBegan = true;
				return runToEnd(signal, force);
			}),
		onAppPhase(name, phase, previous, hasFailed = false) {
			const readyBefore = readyOnce.has(name);
			if (phase === "ready") readyOnce.add(name);
			if (needs.has(name)) trackNeeded(name, phase, readyBefore, hasFailed);
			if (!options.reseeding.has(name)) return;
			if (!isReadyAgain({ phase, previous, readyBefore })) return;
			// The seed running again after it, or the run's own seed still to
			// come, covers this restart.
			if (current?.stoppedBy.has(name) || !ownSeedBegan) return;
			rerun(name);
		},
		rerunsAfterRestart(app) {
			if (options.reseeding.has(app)) return true;
			if (!needs.has(app)) return false;
			return (
				stoppedSeed.has(app) ||
				current?.stoppedBy.has(app) === true ||
				!ownSeedBegan
			);
		},
		idle: () => chain.then(() => {}),
	};
}
