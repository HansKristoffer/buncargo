import { expect, it } from "bun:test";
import type { RunSeedEntry } from "../core/run-registry";
import type { SeedOutcome } from "../types";
import { createSeedRuns } from "./seed-runs";

const succeeded = {
	status: "succeeded",
	result: { exitCode: 0, stdout: "", stderr: "" },
} as SeedOutcome;

// `status` read every app ready while the seed after them still ran.
it("records the seed running, then how it ended, one seed at a time", async () => {
	const recorded: RunSeedEntry[] = [];
	const ends: ((outcome: SeedOutcome) => void)[] = [];
	let asked = Promise.withResolvers<void>();
	/** Resolves once the seed has been run `count` times. */
	const ranTimes = async (count: number) => {
		while (ends.length < count) await asked.promise;
	};
	const seeds = createSeedRuns({
		command: "pnpm -s seed",
		run: () => {
			const ended = Promise.withResolvers<SeedOutcome>();
			ends.push(ended.resolve);
			asked.resolve();
			asked = Promise.withResolvers<void>();
			return ended.promise;
		},
		record: async (seed) => {
			recorded.push(seed);
		},
	});

	const first = seeds.run(new AbortController().signal, false);
	const second = seeds.run(new AbortController().signal, false);
	await ranTimes(1);
	expect(ends).toHaveLength(1);
	expect(recorded.map((seed) => seed.status)).toEqual(["running"]);

	ends[0]?.(succeeded);
	await first;
	await ranTimes(2);
	ends[1]?.({ status: "not-needed" });
	await second;
	expect(recorded.map((seed) => seed.status)).toEqual([
		"running",
		"succeeded",
		"running",
		"not-needed",
	]);
	expect(recorded[1]?.command).toBe("pnpm -s seed");
	expect(recorded[1]?.durationMs).toBeGreaterThanOrEqual(0);
});
