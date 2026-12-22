import { describe, expect, it } from "bun:test";
import type { Clock } from "../core/clock";
import { FunctionsReloadTracker } from "./reload-tracker";

/** A clock the test moves by hand; timers fire as it passes them. */
function manualClock() {
	let now = 0;
	let timers: { at: number; callback: () => void }[] = [];
	const clock: Clock = {
		now: () => now,
		setTimer: (callback, ms) => {
			const timer = { at: now + ms, callback };
			timers.push(timer);
			return () => {
				timers = timers.filter((entry) => entry !== timer);
			};
		},
	};
	const advanceTo = (at: number) => {
		for (;;) {
			const next = timers
				.filter((timer) => timer.at <= at)
				.sort((a, b) => a.at - b.at)[0];
			if (!next) break;
			timers = timers.filter((timer) => timer !== next);
			now = next.at;
			next.callback();
		}
		now = at;
	};
	return { clock, advanceTo };
}

// Measured in Kanpla: Nx wrote `package.json` 4 s before `index.js`, so the
// emulator reloaded the old bundle mid-build and printed it after the build
// ended, then the new one. Its first load took 12 s, a reload about 5 s.
describe("FunctionsReloadTracker", () => {
	it("reports the reload printed last, not the one of the bundle the build was still writing", () => {
		const { clock, advanceTo } = manualClock();
		const tracker = new FunctionsReloadTracker(clock);
		const reloaded: number[] = [];

		tracker.firstLoadStarted();
		advanceTo(12_000);
		tracker.loaded(122);

		// The build: an edit at 20 s, `package.json` at 24 s, exit at 28 s.
		advanceTo(28_000);
		tracker.rebuilt((count) => reloaded.push(count));
		// The old bundle's reload (started at 25 s), then the new one's (29 s).
		advanceTo(30_000);
		tracker.loaded(122);
		expect(reloaded).toEqual([]);
		advanceTo(34_000);
		tracker.loaded(121);
		expect(reloaded).toEqual([]);

		// Not before a debounce and a little more than a first load.
		advanceTo(28_000 + 1000 + 12_000 + 1000);
		expect(reloaded).toEqual([]);
		advanceTo(28_000 + 1000 + 15_000 + 1000);
		expect(reloaded).toEqual([121]);
	});

	it("reports a reload that comes after that wait at once", () => {
		const { clock, advanceTo } = manualClock();
		const tracker = new FunctionsReloadTracker(clock);
		const reloaded: number[] = [];
		tracker.firstLoadStarted();
		advanceTo(2000);
		tracker.loaded(3);

		advanceTo(10_000);
		tracker.rebuilt((count) => reloaded.push(count));
		advanceTo(20_000);
		expect(reloaded).toEqual([]);
		tracker.loaded(4);
		expect(reloaded).toEqual([4]);
		// Reported once.
		tracker.loaded(4);
		expect(reloaded).toEqual([4]);
	});

	it("never counts a load printed before the build ended", () => {
		const { clock, advanceTo } = manualClock();
		const tracker = new FunctionsReloadTracker(clock);
		const reloaded: number[] = [];
		tracker.firstLoadStarted();
		advanceTo(1000);
		tracker.loaded(3);
		advanceTo(5000);
		tracker.rebuilt((count) => reloaded.push(count));
		advanceTo(4000 + 10_000);
		expect(reloaded).toEqual([]);
	});

	it("reports nothing for a build another one replaced, or once cancelled", () => {
		const { clock, advanceTo } = manualClock();
		const tracker = new FunctionsReloadTracker(clock);
		const reloaded: string[] = [];
		tracker.firstLoadStarted();
		advanceTo(1000);
		tracker.loaded(3);

		tracker.rebuilt(() => reloaded.push("first"));
		advanceTo(1500);
		tracker.rebuilt(() => reloaded.push("second"));
		advanceTo(2000);
		tracker.loaded(3);
		advanceTo(10_000);
		expect(reloaded).toEqual(["second"]);

		tracker.rebuilt(() => reloaded.push("cancelled"));
		tracker.cancel();
		advanceTo(20_000);
		tracker.loaded(3);
		expect(reloaded).toEqual(["second"]);
	});

	it("reports no reload once a load after the build failed", () => {
		const { clock, advanceTo } = manualClock();
		const tracker = new FunctionsReloadTracker(clock);
		const reloaded: number[] = [];
		tracker.firstLoadStarted();
		advanceTo(1000);
		tracker.loaded(3);
		advanceTo(5000);
		tracker.rebuilt((count) => reloaded.push(count));
		// The stale reload of the half-written bundle, then the new one fails.
		advanceTo(5500);
		tracker.loaded(3);
		advanceTo(6000);
		tracker.failed();
		advanceTo(60_000);
		expect(reloaded).toEqual([]);
	});
});
