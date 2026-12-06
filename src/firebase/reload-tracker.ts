/**
 * Which of the Functions emulator's reloads read a rebuilt bundle.
 *
 * firebase-tools reloads the function list on every burst of changes in
 * `functions.source` (chokidar, debounced by 1 s), and reloads run side by
 * side. A build that writes its output over a few seconds (Nx writes
 * `package.json` seconds before `index.js`) starts a reload of the old bundle
 * mid-build, whose "Loaded functions definitions" line is printed after the
 * build has ended, just like the one that read the new bundle. Waiting for
 * the first such line, a script would test the old code.
 *
 * Every reload that read the old bundle started before the build exited, and
 * a reload takes about as long as the process's first load. So once the
 * build has exited, a debounce plus a little more than one load later every
 * load that started before it has been printed: the last load seen then is
 * the new bundle's, and one that comes after that time is too.
 */
export interface ReloadTrackerClock {
	now(): number;
	setTimer(callback: () => void, ms: number): () => void;
}

const systemClock: ReloadTrackerClock = {
	now: () => performance.now(),
	setTimer: (callback, ms) => {
		const timer = setTimeout(callback, ms);
		timer.unref?.();
		return () => clearTimeout(timer);
	},
};

/** firebase-tools' debounce between a change and the reload it starts. */
const WATCH_DEBOUNCE_MS = 1000;

/**
 * A reload does the first load's work again (measured: 12.3 s first, 12.1 s
 * for the reload after a rebuild), so it can take longer than the first
 * load: a quarter more, and a second for the debounce timer.
 */
const LOAD_SPREAD = 1.25;
const SLACK_MS = 1000;

/** A load's duration before the first load was timed. */
const UNKNOWN_LOAD_MS = 15_000;

interface PendingReload {
	readonly builtAt: number;
	readonly onReloaded: (count: number) => void;
	/** The count of the last load printed since the build exited. */
	count?: number;
	/** The wait is over: the next load printed is the new bundle's. */
	due: boolean;
	cancelTimer: () => void;
}

export class FunctionsReloadTracker {
	private loadStartedAt: number | undefined;
	/** The function count of the last load printed, the first included. */
	lastCount: number | undefined;
	private loadMs: number | undefined;
	private pending: PendingReload | undefined;

	constructor(private readonly clock: ReloadTrackerClock = systemClock) {}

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
		const now = this.clock.now();
		if (this.loadMs === undefined && this.loadStartedAt !== undefined) {
			this.loadMs = now - this.loadStartedAt;
		}
		const pending = this.pending;
		if (!pending || now < pending.builtAt) return;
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
		const pending = this.pending;
		if (pending && this.clock.now() >= pending.builtAt) this.cancel();
	}

	/** A build exited 0: `onReloaded` gets the reload that read its output. */
	rebuilt(onReloaded: (count: number) => void): void {
		this.cancel();
		const builtAt = this.clock.now();
		const waitMs =
			WATCH_DEBOUNCE_MS +
			(this.loadMs ?? UNKNOWN_LOAD_MS) * LOAD_SPREAD +
			SLACK_MS;
		const pending: PendingReload = {
			builtAt,
			onReloaded,
			due: false,
			cancelTimer: () => {},
		};
		this.pending = pending;
		pending.cancelTimer = this.clock.setTimer(() => {
			if (this.pending !== pending) return;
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
		if (!pending) return;
		pending.cancelTimer();
		this.pending = undefined;
		pending.onReloaded(count);
	}
}
