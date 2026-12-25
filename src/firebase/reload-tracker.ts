import { type Clock, MONOTONIC_CLOCK } from "../core/clock";

/** firebase-tools' debounce between a change and the reload it starts. */
const WATCH_DEBOUNCE_MS = 1000;

/**
 * A reload does the first load's work again (measured: 12.3 s and 12.1 s), so
 * it can take longer: a quarter more, and a second for the debounce timer.
 */
const LOAD_SPREAD = 1.25;
const SLACK_MS = 1000;

/** A load's duration before the first load was timed. */
const UNKNOWN_LOAD_MS = 15_000;

interface PendingReload {
	readonly onReloaded: (count: number) => void;
	/** The count of the last load printed since the build exited. */
	count?: number;
	/** The wait is over: the next load printed is the new bundle's. */
	due: boolean;
	cancelTimer: () => void;
}

/**
 * Which of the Functions emulator's reloads read a rebuilt bundle.
 *
 * firebase-tools reloads on every burst of changes in `functions.source`, and
 * reloads run side by side. A build that writes its output over a few seconds
 * (Nx writes `package.json` seconds before `index.js`) starts a reload of the
 * old bundle whose "Loaded functions definitions" line comes after the build
 * has ended, just like the new bundle's.
 *
 * A reload takes about as long as the first load. So a debounce plus a little
 * more than one load after the build exited, every load that started before it
 * has been printed: the last one seen by then is the new bundle's, and so is
 * any that comes later.
 */
export class FunctionsReloadTracker {
	private loadStartedAt: number | undefined;
	/** The function count of the last load printed, the first included. */
	lastCount: number | undefined;
	private loadMs: number | undefined;
	private pending: PendingReload | undefined;

	constructor(private readonly clock: Clock = MONOTONIC_CLOCK) {}

	/** The emulator began its first load ("Watching … for Cloud Functions"). */
	firstLoadStarted(): void {
		this.cancel();
		this.loadStartedAt = this.clock.now();
		this.loadMs = undefined;
		this.lastCount = undefined;
	}

	/** A "Loaded functions definitions" line, with its function count. */
	loaded(count: number): void {
		this.lastCount = count;
		if (this.loadMs === undefined && this.loadStartedAt !== undefined) {
			this.loadMs = this.clock.now() - this.loadStartedAt;
		}
		const pending = this.pending;
		if (!pending) return;
		if (pending.due) {
			this.finish(count);
			return;
		}
		pending.count = count;
	}

	/**
	 * A load failed: one printed after the build exited read its output, so
	 * no "reloaded" is reported for it (its failure is a step already).
	 */
	failed(): void {
		this.cancel();
	}

	/** A build exited 0: `onReloaded` gets the reload that read its output. */
	rebuilt(onReloaded: (count: number) => void): void {
		this.cancel();
		const waitMs =
			WATCH_DEBOUNCE_MS +
			(this.loadMs ?? UNKNOWN_LOAD_MS) * LOAD_SPREAD +
			SLACK_MS;
		const pending: PendingReload = {
			onReloaded,
			due: false,
			cancelTimer: () => {},
		};
		this.pending = pending;
		pending.cancelTimer = this.clock.setTimer(() => {
			if (pending.count !== undefined) this.finish(pending.count);
			else pending.due = true;
		}, waitMs);
	}

	/** Another build began, or the process is gone: report nothing. */
	cancel(): void {
		this.pending?.cancelTimer();
		this.pending = undefined;
	}

	private finish(count: number): void {
		const pending = this.pending;
		this.cancel();
		pending?.onReloaded(count);
	}
}
