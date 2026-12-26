import { describe, expect, it } from "bun:test";
import type { RunSeedEntry } from "../core/run-registry";
import type { SeedOutcome } from "../types";
import { createSeedRuns, reseedingApps, seedPrerequisites } from "./seed-runs";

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

	it("needs seed.afterApps and what they start after", () => {
		const needed = seedPrerequisites(afterApps, {
			firebase: {},
			admin: { startAfter: ["api"] },
			api: { startAfter: ["firebase"] },
			frontend: { startAfter: ["admin"] },
		});
		expect(needed.toSorted()).toEqual(["admin", "api", "firebase"]);
		expect(seedPrerequisites({ kind: "overlap" }, {})).toEqual([]);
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
	const runs: {
		force: boolean;
		signal: AbortSignal;
		end: (outcome: SeedOutcome) => void;
	}[] = [];
	const recorded: RunSeedEntry[] = [];
	const announced: string[] = [];
	const asked = { count: 0, next: Promise.withResolvers<void>() };
	let spoke = Promise.withResolvers<void>();
	const controller = new AbortController();
	if (options.aborted) controller.abort();

	const seeds = createSeedRuns({
		command: "pnpm -s seed",
		run: (signal, force) => {
			const ended = Promise.withResolvers<SeedOutcome>();
			// Stopped as a real seed is: its process killed, so it rejects.
			signal.addEventListener("abort", () => ended.reject(signal.reason), {
				once: true,
			});
			runs.push({ force, signal, end: ended.resolve });
			asked.count++;
			asked.next.resolve();
			asked.next = Promise.withResolvers<void>();
			return ended.promise;
		},
		record: async (seed) => {
			recorded.push(seed);
		},
		reseeding: new Set(["firebase"]),
		needs: new Set(["firebase", "admin"]),
		signal: controller.signal,
		announce: (text) => {
			announced.push(text);
			spoke.resolve();
			spoke = Promise.withResolvers<void>();
		},
	});
	/** Resolves once a line containing `text` was announced. */
	const said = async (text: string) => {
		while (!announced.some((line) => line.includes(text))) await spoke.promise;
	};
	/** Resolves once the seed has been run `count` times. */
	const ranTimes = async (count: number) => {
		while (asked.count < count) await asked.next.promise;
	};
	const restart = (name: string) => {
		goDown(name);
		comeUp(name);
	};
	const goDown = (name: string) => {
		seeds.onAppPhase(name, "restarting", "ready", false);
		seeds.onAppPhase(name, "starting", "restarting", false);
	};
	const comeUp = (name: string) =>
		seeds.onAppPhase(name, "ready", "starting", false);
	/** The run's apps up, and its own seed run to success. */
	const seeded = async () => {
		comeUp("firebase");
		comeUp("admin");
		const own = seeds.run(new AbortController().signal, false);
		await ranTimes(asked.count + 1);
		runs.at(-1)?.end(succeeded);
		await own;
	};
	const end = () => controller.abort();
	return {
		seeds,
		runs,
		recorded,
		announced,
		ranTimes,
		restart,
		goDown,
		comeUp,
		seeded,
		said,
		end,
	};
}

describe("seed runs", () => {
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
		seeds.onAppPhase("firebase", "ready", "starting", false);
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

	it("leaves the seed alone when an app it does not need restarts", async () => {
		const { seeds, runs, ranTimes, restart, comeUp, seeded } = harness();
		await seeded();
		restart("firebase");
		await ranTimes(2);

		comeUp("frontend");
		restart("frontend");
		expect(runs[1]?.signal.aborted).toBe(false);

		runs[1]?.end(succeeded);
		await seeds.idle();
		expect(runs).toHaveLength(2);
	});

	it("stops a seed an app it needs restarts under, and runs it again once the app is ready", async () => {
		const { seeds, runs, recorded, announced, ranTimes, goDown, comeUp, said } =
			harness();
		comeUp("firebase");
		comeUp("admin");
		const own = seeds.run(new AbortController().signal, false);
		await ranTimes(1);

		goDown("firebase");
		expect(runs[0]?.signal.aborted).toBe(true);
		expect(seeds.rerunsAfterRestart("firebase")).toBe(true);
		// Not before firebase is back.
		await said("Stopped the seed");
		expect(runs).toHaveLength(1);

		comeUp("firebase");
		await ranTimes(2);
		expect(runs[1]?.force).toBe(true);
		runs[1]?.end(succeeded);
		expect((await own).status).toBe("succeeded");
		await seeds.idle();

		// One rerun: firebase's restart becoming ready asked for none more.
		expect(runs).toHaveLength(2);
		expect(recorded.map((seed) => [seed.status, seed.rerunAfter])).toEqual([
			["running", undefined],
			["running", ["firebase"]],
			["succeeded", ["firebase"]],
		]);
		expect(announced.join("\n")).toContain("firebase went down under it");
	});

	it("runs the seed again after an app that keeps its data restarted under it", async () => {
		const { seeds, runs, ranTimes, restart } = harness();
		const own = seeds.run(new AbortController().signal, false);
		seeds.onAppPhase("admin", "ready", "starting", false);
		seeds.onAppPhase("firebase", "ready", "starting", false);
		await ranTimes(1);

		restart("admin");
		await ranTimes(2);
		expect(seeds.rerunsAfterRestart("admin")).toBe(true);
		runs[1]?.end(succeeded);
		await own;

		// Once the seed is done, a restart of it reruns nothing.
		restart("admin");
		await seeds.idle();
		expect(runs).toHaveLength(2);
		expect(seeds.rerunsAfterRestart("admin")).toBe(false);
	});

	it("waits for an app stopped under the seed until it is started again", async () => {
		const { seeds, runs, announced, ranTimes, comeUp, said } = harness();
		comeUp("firebase");
		comeUp("admin");
		const own = seeds.run(new AbortController().signal, false);
		await ranTimes(1);

		seeds.onAppPhase("admin", "down", "ready", false);
		await said("Stopped the seed");
		expect(runs).toHaveLength(1);
		expect(announced.at(-1)).toContain("admin went down under it");
		expect(announced.at(-1)).toContain("buncargo restart");

		comeUp("admin");
		await ranTimes(2);
		runs[1]?.end(succeeded);
		expect((await own).status).toBe("succeeded");
	});

	it("lets the run's own seed, not yet begun, cover a restart before it", async () => {
		const { seeds, runs, recorded, ranTimes, restart, goDown, comeUp, said } =
			harness();
		comeUp("firebase");
		comeUp("admin");
		restart("firebase");
		expect(seeds.rerunsAfterRestart("firebase")).toBe(true);
		expect(seeds.rerunsAfterRestart("admin")).toBe(true);
		await seeds.idle();
		expect(runs).toHaveLength(0);

		// Down as its seed begins: the seed waits for it.
		goDown("firebase");
		const own = seeds.run(new AbortController().signal, false);
		await said("waits for firebase");
		expect(runs).toHaveLength(0);
		comeUp("firebase");
		await ranTimes(1);
		runs[0]?.end(succeeded);
		await own;
		await seeds.idle();
		expect(runs).toHaveLength(1);
		expect(recorded.at(-1)?.status).toBe("succeeded");
	});

	// It would otherwise wait for an app nobody restarts.
	it("fails a seed an app it needs failed under", async () => {
		const { seeds, recorded, ranTimes, comeUp } = harness();
		comeUp("firebase");
		comeUp("admin");
		const own = seeds.run(new AbortController().signal, false);
		await ranTimes(1);

		seeds.onAppPhase("admin", "down", "ready", true);
		await expect(own).rejects.toThrow("admin failed");
		expect(recorded.at(-1)).toMatchObject({
			status: "failed",
			rerunAfter: ["admin"],
		});
	});

	it("fails a seed waiting on an app whose restart failed", async () => {
		const { seeds, ranTimes, goDown, comeUp, said } = harness();
		comeUp("firebase");
		comeUp("admin");
		const own = seeds.run(new AbortController().signal, false);
		await ranTimes(1);

		goDown("admin");
		await said("Stopped the seed");
		seeds.onAppPhase("admin", "down", "starting", true);
		await expect(own).rejects.toThrow("admin failed");
	});

	it("never counts a rerun an app's restart stopped as failed, and runs it again", async () => {
		const { runs, recorded, announced, ranTimes, restart, seeded, seeds } =
			harness();
		await seeded();
		restart("firebase");
		await ranTimes(2);
		restart("firebase");
		await ranTimes(3);
		runs[2]?.end(succeeded);
		await seeds.idle();

		expect(runs).toHaveLength(3);
		expect(recorded.some((seed) => seed.status === "failed")).toBe(false);
		expect(recorded.at(-1)).toMatchObject({
			status: "succeeded",
			rerunAfter: ["firebase"],
		});
		expect(announced.some((text) => text.includes("failed"))).toBe(false);
	});

	it("leaves an app that keeps its data, and a run that ended, alone", async () => {
		const kept = harness();
		kept.seeds.onAppPhase("admin", "ready", "starting", false);
		kept.restart("admin");
		await kept.seeds.idle();
		expect(kept.runs).toHaveLength(0);

		const ended = harness({ aborted: true });
		ended.seeds.onAppPhase("firebase", "ready", "starting", false);
		ended.restart("firebase");
		await ended.seeds.idle();
		expect(ended.runs).toHaveLength(0);
	});

	it("reruns nothing for an app ready for the first time, or still ready (a detached server adopted)", async () => {
		const { seeds, runs, ranTimes, comeUp } = harness();
		const own = seeds.run(new AbortController().signal, false);
		await ranTimes(1);
		runs[0]?.end(succeeded);
		await own;

		comeUp("firebase");
		seeds.onAppPhase("firebase", "ready", "ready", false);
		await seeds.idle();
		expect(runs).toHaveLength(1);
	});

	it("neither records nor reports a rerun the run's end stopped as failed", async () => {
		const { seeds, runs, recorded, announced, ranTimes, restart, end, seeded } =
			harness();
		await seeded();
		restart("firebase");
		await ranTimes(2);
		end();
		runs[1]?.end(failed);
		await seeds.idle();

		expect(recorded.map((seed) => seed.status)).toEqual([
			"running",
			"succeeded",
			"running",
		]);
		expect(announced.some((text) => text.includes("failed"))).toBe(false);
	});

	it("says a failed rerun without failing the run", async () => {
		const { seeds, runs, recorded, announced, ranTimes, restart, seeded } =
			harness();
		await seeded();
		restart("firebase");
		await ranTimes(2);
		runs[1]?.end(failed);
		await seeds.idle();

		expect(recorded.at(-1)?.status).toBe("failed");
		expect(announced.at(-1)).toContain("failed");
	});
});
