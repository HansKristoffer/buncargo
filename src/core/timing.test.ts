import { describe, expect, it } from "bun:test";
import { observeStartupMetrics, recordStartupMetric } from "./startup-metrics";
import { createNoopPhaseTimer, createPhaseTimer, withPhase } from "./timing";

describe("startup timing", () => {
	it("includes entry time, failures, and numeric counters in a single report", async () => {
		let now = 30;
		const lines: string[] = [];
		const timer = createPhaseTimer({
			startedAt: 0,
			now: () => now,
			json: true,
			log: (line) => lines.push(line),
		});
		await timer.run(async () => {
			await expect(
				timer.measure("config", async () => {
					now += 10;
					throw new Error("invalid");
				}),
			).rejects.toThrow("invalid");
			recordStartupMetric("subprocesses", 2);
		});
		now = 90;
		timer.report();
		timer.report();
		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0] ?? "null")).toEqual({
			type: "buncargo.startup",
			totalMs: 90,
			phases: [{ name: "config", durationMs: 10 }],
			counters: { subprocesses: 2 },
		});
	});

	it("hands back what it measured and records nothing when disabled", async () => {
		const timer = createNoopPhaseTimer();
		expect(await timer.measure("work", async () => 42)).toBe(42);
		expect(timer.phases()).toEqual([]);
	});

	it("isolates metric counters and ambient phases between concurrent runs", async () => {
		let nowA = 0;
		let nowB = 0;
		const timerA = createPhaseTimer({
			startedAt: 0,
			now: () => nowA,
			log: () => {},
		});
		const timerB = createPhaseTimer({
			startedAt: 0,
			now: () => nowB,
			log: () => {},
		});

		const gateA = Promise.withResolvers<void>();
		const gateB = Promise.withResolvers<void>();

		const runA = timerA.run(async () => {
			await withPhase("boot", async () => {
				recordStartupMetric("subprocesses", 3);
				nowA += 15;
				gateB.resolve();
				await gateA.promise;
				await withPhase("migrations", async () => {
					nowA += 5;
				});
			});
		});
		const runB = timerB.run(async () => {
			await gateB.promise;
			await withPhase("checks", async () => {
				recordStartupMetric("subprocesses", 1);
				recordStartupMetric("healthRetries", 4);
				nowB += 8;
				gateA.resolve();
			});
		});

		await Promise.all([runA, runB]);
		timerA.report();
		timerB.report();

		expect(timerA.reported()).toEqual({
			totalMs: 20,
			phases: [
				{ name: "migrations", durationMs: 5, parent: "boot" },
				{ name: "boot", durationMs: 20 },
			],
			counters: { subprocesses: 3 },
		});
		expect(timerB.reported()).toEqual({
			totalMs: 8,
			phases: [{ name: "checks", durationMs: 8 }],
			counters: { subprocesses: 1, healthRetries: 4 },
		});
	});

	it("isolates a scoped timer from concurrent unscoped metrics while still notifying global observers", async () => {
		const external: Array<[string, number]> = [];
		const stopExternal = observeStartupMetrics((name, amount) => {
			external.push([name, amount]);
		});

		try {
			const timer = createPhaseTimer({
				startedAt: 0,
				now: () => 10,
				log: () => {},
			});
			const gate = Promise.withResolvers<void>();
			const scopedRun = timer.run(async () => {
				recordStartupMetric("subprocesses", 2);
				await gate.promise;
				recordStartupMetric("subprocesses", 1);
			});

			// Unscoped concurrent work must not bleed into `timer`, which is
			// running via `timer.run()`, while still reaching external observers.
			recordStartupMetric("subprocesses", 50);
			gate.resolve();
			await scopedRun;
			timer.report();

			expect(timer.reported()?.counters).toEqual({ subprocesses: 3 });
			expect(external).toEqual([
				["subprocesses", 2],
				["subprocesses", 50],
				["subprocesses", 1],
			]);
		} finally {
			stopExternal();
		}
	});
});
