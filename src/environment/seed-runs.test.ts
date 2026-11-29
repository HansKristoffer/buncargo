import { describe, expect, it } from "bun:test";
import type { RunSeedEntry } from "../core/run-registry";
import type { SeedOutcome } from "../types";
import { createSeedRuns, isReadyAgain, reseedingApps } from "./seed-runs";

const afterApps = {
	kind: "after-apps",
	apps: ["firebase", "admin"],
	beforeOtherApps: false,
	force: false,
} as const;
const apps = {
	firebase: { ephemeralData: true },
	admin: { ephemeralData: false },
	frontend: { ephemeralData: true },
};

describe("which restart reruns the seed", () => {
	it("is an app in seed.afterApps whose data lives only in memory", () => {
		expect(reseedingApps(afterApps, apps)).toEqual(["firebase"]);
	});

	it("is none in a run that does not seed after its apps", () => {
		expect(reseedingApps({ kind: "none" }, apps)).toEqual([]);
		expect(reseedingApps({ kind: "overlap" }, apps)).toEqual([]);
	});

	it("is a restart becoming ready, never the first start", () => {
		const step = { phase: "ready", previous: "starting" } as const;
		expect(isReadyAgain({ ...step, readyBefore: false })).toBe(false);
		expect(isReadyAgain({ ...step, readyBefore: true })).toBe(true);
		// Still ready (a detached server adopted): nothing restarted.
		expect(
			isReadyAgain({ phase: "ready", previous: "ready", readyBefore: true }),
		).toBe(false);
		expect(
			isReadyAgain({
				phase: "restarting",
				previous: "ready",
				readyBefore: true,
			}),
		).toBe(false);
	});
});

const succeeded = {
	status: "succeeded",
	result: { exitCode: 0, stdout: "", stderr: "" },
} as SeedOutcome;

const failed = {
	status: "failed",
	result: { exitCode: 1, stdout: "", stderr: "boom" },
	command: "pnpm -s seed",
	tail: [],
} as SeedOutcome;

/** Seed runs whose every run waits for the test to end it. */
function harness(options: { aborted?: boolean } = {}) {
	const runs: { force: boolean; end: (outcome: SeedOutcome) => void }[] = [];
	const recorded: RunSeedEntry[] = [];
	const announced: string[] = [];
	const asked = { count: 0, next: Promise.withResolvers<void>() };
	const controller = new AbortController();
	if (options.aborted) controller.abort();

	const seeds = createSeedRuns({
		command: "pnpm -s seed",
		run: (_signal, force) => {
			const ended = Promise.withResolvers<SeedOutcome>();
			runs.push({ force, end: ended.resolve });
			asked.count++;
			asked.next.resolve();
			asked.next = Promise.withResolvers<void>();
			return ended.promise;
		},
		record: async (seed) => {
			recorded.push(seed);
		},
		reseeding: new Set(["firebase"]),
		signal: controller.signal,
		announce: (text) => announced.push(text),
	});
	/** Resolves once the seed has been run `count` times. */
	const ranTimes = async (count: number) => {
		while (asked.count < count) await asked.next.promise;
	};
	const restart = (name: string) => {
		seeds.onAppPhase(name, "restarting", "ready");
		seeds.onAppPhase(name, "starting", "restarting");
		seeds.onAppPhase(name, "ready", "starting");
	};
	const end = () => controller.abort();
	return { seeds, runs, recorded, announced, ranTimes, restart, end };
}

describe("seed runs", () => {
	// `status` read every app ready while the seed after them still ran.
	it("records the seed running, then how it ended, one seed at a time", async () => {
		const { seeds, runs, recorded, ranTimes } = harness();
		const first = seeds.run(new AbortController().signal, false);
		const second = seeds.run(new AbortController().signal, false);
		await ranTimes(1);
		expect(runs).toHaveLength(1);
		expect(recorded.map((seed) => seed.status)).toEqual(["running"]);

		runs[0]?.end(succeeded);
		await first;
		await ranTimes(2);
		runs[1]?.end({ status: "not-needed" });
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

	it("reruns the seed, forced, once a restarted app is ready again", async () => {
		const { seeds, runs, recorded, announced, ranTimes, restart } = harness();
		seeds.onAppPhase("firebase", "ready", "starting");
		const first = seeds.run(new AbortController().signal, false);
		await ranTimes(1);
		runs[0]?.end(succeeded);
		await first;

		restart("firebase");
		await ranTimes(2);
		// Its skip-check would read the other services' data and skip it.
		expect(runs[1]?.force).toBe(true);
		runs[1]?.end(succeeded);
		await seeds.idle();

		expect(recorded.map((seed) => [seed.status, seed.rerunAfter])).toEqual([
			["running", undefined],
			["succeeded", undefined],
			["running", ["firebase"]],
			["succeeded", ["firebase"]],
		]);
		expect(announced[0]).toContain("Rerunning the seed (pnpm -s seed)");
	});

	it("runs one seed at a time, and one rerun for restarts asked meanwhile", async () => {
		const { seeds, runs, ranTimes, restart } = harness();
		seeds.onAppPhase("firebase", "ready", "starting");
		const first = seeds.run(new AbortController().signal, false);
		await ranTimes(1);

		// Two restarts while the run's own seed still runs.
		restart("firebase");
		restart("firebase");
		expect(runs).toHaveLength(1);

		runs[0]?.end(succeeded);
		await first;
		await ranTimes(2);
		runs[1]?.end(succeeded);
		await seeds.idle();
		expect(runs).toHaveLength(2);
	});

	it("leaves an app that keeps its data, and a run that ended, alone", async () => {
		const kept = harness();
		kept.seeds.onAppPhase("admin", "ready", "starting");
		kept.restart("admin");
		await kept.seeds.idle();
		expect(kept.runs).toHaveLength(0);

		const ended = harness({ aborted: true });
		ended.seeds.onAppPhase("firebase", "ready", "starting");
		ended.restart("firebase");
		await ended.seeds.idle();
		expect(ended.runs).toHaveLength(0);
	});

	// Ctrl-C during a rerun kills the seed, which then exits non-zero: the
	// run said the seed failed and recorded it so as it ended.
	it("neither records nor reports a rerun the run's end stopped as failed", async () => {
		const { seeds, runs, recorded, announced, ranTimes, restart, end } =
			harness();
		seeds.onAppPhase("firebase", "ready", "starting");
		restart("firebase");
		await ranTimes(1);
		end();
		runs[0]?.end(failed);
		await seeds.idle();

		expect(recorded.map((seed) => seed.status)).toEqual(["running"]);
		expect(announced.some((text) => text.includes("failed"))).toBe(false);
	});

	it("says a failed rerun without failing the run", async () => {
		const { seeds, runs, recorded, announced, ranTimes, restart } = harness();
		seeds.onAppPhase("firebase", "ready", "starting");
		restart("firebase");
		await ranTimes(1);
		runs[0]?.end(failed);
		await seeds.idle();

		expect(recorded.at(-1)?.status).toBe("failed");
		expect(announced.at(-1)).toContain("failed");
	});
});
