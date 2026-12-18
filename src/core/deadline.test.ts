import { describe, expect, it } from "bun:test";
import {
	exponentialBackoff,
	fixedBackoff,
	pollWith,
	sleepWith,
} from "./deadline";
import { CancelledError, isCancellation } from "./errors";
import { createTestClock } from "./test-env.testing";

describe("backoff policies", () => {
	it("computes fixed and capped exponential delays", () => {
		const fixed = fixedBackoff(50);
		expect([fixed(0), fixed(1), fixed(5)]).toEqual([50, 50, 50]);

		const exp = exponentialBackoff({ initialMs: 20, maxMs: 200 });
		expect([exp(0), exp(1), exp(2), exp(3), exp(4), exp(5)]).toEqual([
			20, 40, 80, 160, 200, 200,
		]);
	});

	it("keeps equal-jittered exponential delays within [base, 2 * base]", () => {
		const jittered = exponentialBackoff({
			initialMs: 1,
			maxMs: 20,
			jitter: "equal",
		});
		for (let i = 0; i < 40; i++) {
			const first = jittered(0);
			expect(first).toBeGreaterThanOrEqual(1);
			expect(first).toBeLessThanOrEqual(2);

			const capped = jittered(10);
			expect(capped).toBeGreaterThanOrEqual(20);
			expect(capped).toBeLessThanOrEqual(40);
		}
	});
});

describe("pollWith & sleepWith on TestClock", () => {
	it("drives exponential backoff polling to completion in zero wall time", async () => {
		const clock = createTestClock(1_000);
		const timestamps: number[] = [];
		let attempts = 0;

		const polling = pollWith(
			clock,
			() => {
				timestamps.push(clock.now());
				attempts += 1;
				return attempts === 4 ? "ready" : undefined;
			},
			{
				timeoutMs: 500,
				intervalMs: exponentialBackoff({ initialMs: 20, maxMs: 200 }),
			},
		);

		await clock.advanceAsync(200);
		expect(await polling).toBe("ready");
		// Checks run at t=1000, +20 (1020), +40 (1060), +80 (1140).
		expect(timestamps).toEqual([1_000, 1_020, 1_060, 1_140]);
		expect(clock.pendingTimers()).toBe(0);
	});

	it("clamps the final sleep to the remaining deadline and resolves undefined", async () => {
		const clock = createTestClock(0);
		const timestamps: number[] = [];

		const polling = pollWith(
			clock,
			() => {
				timestamps.push(clock.now());
				return false;
			},
			{ timeoutMs: 75, intervalMs: 50 },
		);

		await clock.advanceAsync(100);
		expect(await polling).toBeUndefined();
		expect(timestamps).toEqual([0, 50, 75]);
		expect(clock.pendingTimers()).toBe(0);
	});

	it("cancels pending virtual timers when aborted", async () => {
		const clock = createTestClock(0);
		const controller = new AbortController();
		const sleeping = sleepWith(clock, 10_000, controller.signal);

		expect(clock.pendingTimers()).toBe(1);
		controller.abort(new CancelledError("stop sleep"));

		try {
			await sleeping;
			throw new Error("expected rejection");
		} catch (error) {
			expect(isCancellation(error)).toBe(true);
		}
		expect(clock.pendingTimers()).toBe(0);
	});
});
