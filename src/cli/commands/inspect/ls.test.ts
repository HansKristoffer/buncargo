import { describe, expect, it } from "bun:test";
import type { SweepResult } from "../../../container-runtime";
import type { RunEntry } from "../../../core/run-registry";
import { runEntry } from "../../../core/run-registry.testing";
import { WATCHDOG_OWNER_DEAD_GRACE_MS } from "../../../core/watchdog-constants";
import { buildLsJson, describeFinishedRun } from "./ls";

const NOW = Date.parse("2026-11-03T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

function finished(
	lifecycle: RunEntry["lifecycle"],
	hold: RunEntry["hold"],
): RunEntry {
	return runEntry({ lifecycle, hold });
}

describe("describeFinishedRun", () => {
	const threeMinutes = {
		kind: "timed",
		ms: 180_000,
		inherited: false,
	} as const;

	it("counts a released run's hold down", () => {
		const run = finished({ state: "released", at: ago(60_000) }, threeMinutes);
		expect(describeFinishedRun(run, NOW)).toBe("released; held, 2m left");
	});

	it("shows a crashed run inside its grace, which used to show nothing", () => {
		const run = finished({ state: "lost", at: ago(0) }, threeMinutes);
		const minutes = Math.ceil(WATCHDOG_OWNER_DEAD_GRACE_MS / 60_000);
		expect(describeFinishedRun(run, NOW)).toBe(
			`owner gone; held, ${minutes}m left`,
		);
	});

	it("says when the containers are kept for the checkout, or already due", () => {
		const kept = finished(
			{ state: "released", at: ago(60_000) },
			{ kind: "checkout" },
		);
		expect(describeFinishedRun(kept, NOW)).toBe(
			"released; held until this checkout is removed",
		);
		const due = finished({ state: "released", at: ago(600_000) }, threeMinutes);
		expect(describeFinishedRun(due, NOW)).toBe("released; held, removal due");
	});
});

describe("buildLsJson", () => {
	it("shapes active runs, held runs, foreign stacks, swept stacks and failures", () => {
		const active = runEntry({
			sessionId: "sess-live",
			projectName: "myapp",
			root: "/repo/main",
			pid: 4242,
			lifecycle: { state: "live" },
		});
		const released = runEntry({
			sessionId: "sess-held",
			projectName: "myapp-wt",
			root: "/repo/wt",
			lifecycle: { state: "released", at: ago(60_000) },
			hold: { kind: "timed", ms: 180_000, inherited: false },
		});
		const sweep: SweepResult = {
			answered: ["docker"],
			containers: 2,
			liveRuns: 1,
			pendingStacks: 0,
			retired: [],
			runs: [active, released],
			liveSessions: new Set(["sess-live"]),
			remaining: [
				{
					projectName: "myapp",
					root: "/repo/main",
					runtime: "docker",
					containers: [
						{
							id: "c1",
							name: "myapp-db-1",
							project: "myapp",
							service: "postgres",
							state: "running",
							status: "Up 2 minutes",
							ports: "127.0.0.1:5432->5432/tcp",
							root: "/repo/main",
							worktree: "",
							runtime: "docker",
						},
					],
				},
				{
					projectName: "myapp-wt",
					root: "/repo/wt",
					runtime: "docker",
					containers: [
						{
							id: "c2",
							name: "myapp-wt-db-1",
							project: "myapp-wt",
							service: "postgres",
							state: "exited",
							status: "Exited (0) 1 minute ago",
							ports: "",
							root: "/repo/wt",
							worktree: "wt",
							runtime: "docker",
						},
					],
				},
			],
			swept: [
				{
					projectName: "old-wt",
					root: "/repo/old",
					runtime: "docker",
					reason: "checkout deleted",
				},
			],
			foreign: [],
			failed: [
				{
					projectName: "broken",
					root: "/repo/broken",
					error: "permission denied",
				},
			],
		};

		const json = buildLsJson(sweep, {
			now: NOW,
			proxy: undefined,
			connections: undefined,
			recentStops: [],
		});
		expect(json.version).toBe(1);
		expect(json.answered).toEqual(["docker"]);
		expect(json.environments).toHaveLength(2);
		expect(json.environments[0]).toMatchObject({
			projectName: "myapp",
			root: "/repo/main",
			worktree: null,
			runtime: "docker",
			run: { state: "active", pid: 4242, sessionId: "sess-live" },
			foreign: null,
			containers: [{ service: "postgres", up: true }],
		});
		expect(json.environments[1]).toMatchObject({
			projectName: "myapp-wt",
			worktree: "wt",
			run: {
				state: "released",
				sessionId: "sess-held",
				description: "released; held, 2m left",
			},
			containers: [{ service: "postgres", up: false }],
		});
		expect(json.swept).toHaveLength(1);
		expect(json.swept[0]?.projectName).toBe("old-wt");
		expect(json.failed).toEqual([
			{ projectName: "broken", error: "permission denied" },
		]);
	});
});
