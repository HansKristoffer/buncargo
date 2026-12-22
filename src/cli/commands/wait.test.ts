import { beforeEach, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { startTimer } from "hanzio";
import {
	buildRunEntry,
	patchRun,
	publishRun,
	type RunAppEntry,
} from "../../core/run-registry";
import { envWith, useTempDirs, useTempHome } from "../../core/test-env.testing";
import { CLI, runCli } from "../cli.testing";
import {
	healthVerdict,
	newestLiveRun,
	parseStepSince,
	pollRuns,
	seedWaitVerdict,
	stepVerdict,
	WAIT_EXIT,
	warmVerdict,
} from "./wait";

useTempHome();
const tempDir = useTempDirs();
let root: string;

beforeEach(async () => {
	root = tempDir("buncargo-wait-root-");
	writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: [] }));
	// This test process stands in for the `dev` run, so the entry is live.
	await publishRun({
		...buildRunEntry({
			sessionId: "wait-session",
			projectPrefix: "shop",
			projectName: "shop",
			root,
			isWorktree: false,
		}),
		apps: [
			{
				name: "platform",
				port: 5173,
				url: "http://localhost:5173",
				loopbackUrl: "http://localhost:5173",
				status: "starting",
				pid: process.pid,
			},
		],
	});
});
function wait(...args: string[]) {
	return Bun.spawn([...CLI, "wait", ...args], {
		cwd: root,
		env: envWith(),
		stdout: "pipe",
		stderr: "pipe",
	});
}

it("returns once the app is healthy", async () => {
	const child = wait("--app=platform", "--timeout=10");
	await Bun.sleep(300);
	await patchRun("wait-session", {
		apps: [{ name: "platform", status: "ready" }],
	});
	expect(await child.exited).toBe(0);
});

it("holds until the app stops", async () => {
	await patchRun("wait-session", {
		apps: [{ name: "platform", status: "ready" }],
	});
	// It says nothing once it holds. Without `--hold` it answers at that point:
	// that many times over is enough, on however busy a machine.
	const elapsed = startTimer();
	expect(await wait("--app=platform").exited).toBe(0);
	const child = wait("--app=platform", "--hold");
	await Bun.sleep(Math.max(1500, 4 * elapsed()));
	expect(child.exitCode).toBeNull();
	await patchRun("wait-session", {
		apps: [{ name: "platform", status: "stopped" }],
	});
	expect(await child.exited).toBe(0);
}, 30_000);

// A signal wins over what the poll read, even an app that came up in it:
// the wait reports it interrupted (128 + the signal), never healthy.
it("reports an interrupted wait as interrupted, whatever its last poll read", async () => {
	const ready = { name: "platform", status: "ready" } as const;
	const poll = (
		app: RunAppEntry,
		interrupted: "SIGINT" | "SIGTERM" | undefined,
		deadline: number,
	) =>
		pollRuns(async () => app, healthVerdict, {
			deadline,
			interrupted: () => interrupted,
			next: async () => {},
		});
	expect(await poll(ready, "SIGTERM", Infinity)).toEqual({
		last: ready,
		kind: "interrupted",
		code: 143,
	});
	const starting = { name: "platform", status: "starting" } as const;
	expect(await poll(starting, "SIGINT", 0)).toMatchObject({ code: 130 });
	expect(await poll(ready, undefined, 0)).toMatchObject({
		kind: "settled",
		value: "ready",
	});
	expect(await poll(starting, undefined, 0)).toMatchObject({
		kind: "timed-out",
	});
});

it("times out, naming a missing app", async () => {
	const child = wait("--app=nope", "--timeout=1");
	expect(await child.exited).toBe(2);
	expect(await new Response(child.stderr).text()).toContain(
		"has an app named nope",
	);
});

it("fails fast with exit 5 when no live run exists for --app or --app --warmed", async () => {
	const emptyRoot = tempDir("buncargo-wait-empty-");
	writeFileSync(
		join(emptyRoot, "package.json"),
		JSON.stringify({ workspaces: [] }),
	);
	const res = runCli(
		emptyRoot,
		["wait", "--app=platform", "--timeout=120", "--json"],
		{ env: envWith() },
	);
	expect(res.exitCode).toBe(WAIT_EXIT.runEnded);
	expect(JSON.parse(res.stdout)).toMatchObject({
		version: 1,
		app: "platform",
		mode: "health",
		outcome: "run-ended",
		exitCode: WAIT_EXIT.runEnded,
	});

	const warmed = runCli(
		emptyRoot,
		["wait", "--app=platform", "--warmed", "--timeout=120", "--json"],
		{ env: envWith() },
	);
	expect(warmed.exitCode).toBe(WAIT_EXIT.runEnded);
	expect(JSON.parse(warmed.stdout)).toMatchObject({
		version: 1,
		app: "platform",
		mode: "warmed",
		outcome: "run-ended",
		exitCode: WAIT_EXIT.runEnded,
	});
});

describe("wait --step", () => {
	const at = (ms: number) => new Date(ms).toISOString();
	const row = (milestones: { text: string; at: string; failed?: boolean }[]) =>
		({ name: "firebase", status: "ready", milestones }) as const;

	it("reaches the first matching step at or after --since, and passes over older ones", () => {
		const seen = new Set<string>();
		const app = row([
			{ text: "functions loaded: 3", at: at(1_000) },
			{ text: "functions rebuild started (src/a.ts changed)", at: at(2_000) },
			{ text: "functions loaded: 4", at: at(3_000) },
		]);
		const verdict = stepVerdict(app, {
			pattern: /functions loaded/,
			sinceMs: 2_000,
			startedMs: 2_000,
			seen,
		});
		expect(verdict.kind).toBe("reached");
		expect(verdict.fresh.map((step) => step.text)).toEqual([
			"functions rebuild started (src/a.ts changed)",
			"functions loaded: 4",
		]);
	});

	it("stops at a failed step that comes before a match, and reports each step once", () => {
		const seen = new Set<string>();
		const pending = row([{ text: "functions rebuild started", at: at(2_000) }]);
		const input = {
			pattern: /functions loaded/,
			sinceMs: 0,
			startedMs: 0,
			seen,
		};
		expect(stepVerdict(pending, input)).toMatchObject({ kind: "pending" });
		const failed = row([
			{ text: "functions rebuild started", at: at(2_000) },
			{
				text: "functions rebuild failed: exited with 2",
				at: at(3_000),
				failed: true,
			},
			{ text: "functions loaded: 4", at: at(4_000) },
		]);
		const verdict = stepVerdict(failed, input);
		expect(verdict.kind).toBe("failed");
		expect(verdict.fresh.map((step) => step.text)).toEqual([
			"functions rebuild failed: exited with 2",
		]);
	});

	// --since=30s exited 3 on a build that failed before the fix, though the
	// reload after the fix had come since.
	it("lets the newest step before the wait decide, and the first one after it", () => {
		const steps = row([
			{ text: "functions rebuild failed", at: at(2_000), failed: true },
			{ text: "functions reloaded: 4", at: at(3_000) },
		]);
		const input = {
			pattern: /functions reloaded/,
			sinceMs: 0,
			startedMs: 10_000,
			seen: new Set<string>(),
		};
		expect(stepVerdict(steps, input).kind).toBe("reached");
		// After the wait began, the first one decides.
		expect(
			stepVerdict(steps, { ...input, startedMs: 0, seen: new Set() }).kind,
		).toBe("failed");
	});

	it("never reaches a failed step, even one whose text matches", () => {
		const app = row([
			{
				text: "functions failed to reload: ENOENT",
				at: at(2_000),
				failed: true,
			},
		]);
		expect(
			stepVerdict(app, {
				pattern: /reload/,
				sinceMs: 0,
				startedMs: 0,
				seen: new Set(),
			}).kind,
		).toBe("failed");
	});

	it("ends when the app goes down", () => {
		expect(
			stepVerdict(
				{ name: "firebase", status: "failed" },
				{ pattern: /x/, sinceMs: 0, startedMs: 0, seen: new Set() },
			).kind,
		).toBe("down");
	});

	it("reads --since as a duration back from now or a timestamp", () => {
		expect(parseStepSince("30s", 100_000)).toBe(70_000);
		expect(parseStepSince("2026-11-30T12:00:00.000Z", 0)).toBe(
			Date.parse("2026-11-30T12:00:00.000Z"),
		);
		expect(parseStepSince("soon", 0)).toBeUndefined();
	});

	it("exits 0 on the step, and 3 when a failed step comes first", async () => {
		const pid = process.pid;
		const before = new Date().toISOString();
		await patchRun("wait-session", {
			milestones: [
				{ app: "platform", pid, text: "functions rebuilt in 1.0s", at: before },
				{ app: "platform", pid, text: "functions loaded: 2", at: before },
			],
		});
		const reached = wait(
			"--app=platform",
			"--step=functions loaded",
			`--since=${before}`,
			"--timeout=10",
		);
		expect(await reached.exited).toBe(WAIT_EXIT.ok);
		expect(await new Response(reached.stdout).text()).toContain(
			"platform: functions loaded: 2",
		);

		const later = new Date(Date.parse(before) + 1).toISOString();
		await patchRun("wait-session", {
			milestones: [
				{
					app: "platform",
					pid,
					text: "functions rebuild failed: exited with 2",
					at: later,
					failed: true,
				},
			],
		});
		const failing = wait(
			"--app=platform",
			"--step=functions loaded",
			`--since=${later}`,
			"--timeout=10",
		);
		expect(await failing.exited).toBe(WAIT_EXIT.stepFailed);
	}, 15_000);

	it("refuses --since without --step, and a --step that is no regular expression", async () => {
		const since = wait("--app=platform", "--since=5m");
		expect(await since.exited).toBe(1);
		const bad = wait("--app=platform", "--step=(");
		expect(await bad.exited).toBe(1);
		expect(await new Response(bad.stderr).text()).toContain(
			"--step is not a regular expression",
		);
	});
});

// `dev --detach` returns before a seed.afterApps seed, and only `--timing`
// waited for it: scripts had no direct way to.
// `wait --step=warmed` timed out when warm-up had finished before the call,
// and matched the first path warmed rather than all of them.
describe("wait --warmed", () => {
	const at = (ms: number) => new Date(ms).toISOString();
	const row = (
		milestones: { text: string; at: string; failed?: boolean }[],
		warm: string[] = ["/login", "/t"],
		status: "starting" | "ready" | "failed" = "ready",
	) => ({ name: "admin", status, warm, milestones }) as const;

	it("waits for every path of the warm list, those warmed before the call included", () => {
		const seen = new Set<string>();
		const first = row([
			{ text: "compiled", at: at(500) },
			{ text: "warmed /login in 51.1s", at: at(1_000) },
		]);
		const pending = warmVerdict(first, seen);
		expect(pending.kind).toBe("pending");
		expect(pending.fresh.map((step) => step.text)).toEqual([
			"warmed /login in 51.1s",
		]);

		const done = warmVerdict(
			row([...first.milestones, { text: "warmed /t in 4.1s", at: at(2_000) }]),
			seen,
		);
		expect(done.kind).toBe("warmed");
		// Each step once.
		expect(done.fresh.map((step) => step.text)).toEqual(["warmed /t in 4.1s"]);
	});

	it("tells a path apart from one it prefixes", () => {
		expect(
			warmVerdict(
				row([{ text: "warmed /tt in 1.0s", at: at(1) }], ["/t", "/tt"]),
				new Set(),
			).kind,
		).toBe("pending");
	});

	it("fails on a path that failed to warm, and has nothing to wait for without a warm list", () => {
		const failed = warmVerdict(
			row([
				{ text: "warmed /login in 5.2s", at: at(1) },
				{ text: "warming /t answered 500 after 3.1s", at: at(2), failed: true },
			]),
			new Set(),
		);
		expect(failed.kind).toBe("failed");
		expect(failed.failed.map((step) => step.text)).toEqual([
			"warming /t answered 500 after 3.1s",
		]);
		expect(
			warmVerdict({ name: "admin", status: "ready" }, new Set()).kind,
		).toBe("no-warm");
		expect(warmVerdict(row([], ["/"], "failed"), new Set()).kind).toBe("down");
		expect(warmVerdict(undefined, new Set()).kind).toBe("pending");
	});

	it("returns at once when warm-up finished before the call, and exits 4 without a warm list", async () => {
		await patchRun("wait-session", {
			apps: [{ name: "platform", status: "ready" }],
		});
		const none = wait("--app=platform", "--warmed", "--timeout=5");
		expect(await none.exited).toBe(WAIT_EXIT.noSeed);
		expect(await new Response(none.stderr).text()).toContain(
			"has no warm list",
		);

		await patchRun("wait-session", {
			apps: [{ name: "platform", status: "ready", warm: ["/login"] }],
			milestones: [
				{
					app: "platform",
					pid: process.pid,
					text: "warmed /login in 1.0s",
					at: new Date().toISOString(),
				},
			],
		});
		const warmed = wait("--app=platform", "--warmed", "--timeout=5");
		expect(await warmed.exited).toBe(WAIT_EXIT.ok);
		expect(await new Response(warmed.stdout).text()).toContain(
			"platform: warmed /login in 1.0s",
		);
	}, 15_000);
});

describe("wait --seed", () => {
	const seed = (status: "running" | "succeeded" | "failed" | "not-needed") => ({
		status,
		command: "pnpm -s seed",
		startedAt: new Date().toISOString(),
	});

	it("reads the newest live run's latest seed", () => {
		expect(seedWaitVerdict(undefined)).toBe("run-ended");
		expect(seedWaitVerdict({})).toBe("no-seed");
		expect(seedWaitVerdict({ seedPlanned: true })).toBe("pending");
		expect(seedWaitVerdict({ seed: seed("running") })).toBe("pending");
		expect(seedWaitVerdict({ seed: seed("succeeded") })).toBe("succeeded");
		expect(seedWaitVerdict({ seed: seed("not-needed") })).toBe("not-needed");
		expect(seedWaitVerdict({ seed: seed("failed") })).toBe("failed");

		const live = { state: "live" as const };
		const released = { state: "released" as const, at: "2026-11-30T10:00:00Z" };
		expect(
			newestLiveRun([
				{ startedAt: "2026-11-30T09:00:00Z", lifecycle: live },
				{ startedAt: "2026-11-30T11:00:00Z", lifecycle: released },
				{ startedAt: "2026-11-30T10:00:00Z", lifecycle: live },
			])?.startedAt,
		).toBe("2026-11-30T10:00:00Z");
	});

	it("exits 4 for a run that runs no seed after its apps", async () => {
		expect(await wait("--seed", "--timeout=5").exited).toBe(WAIT_EXIT.noSeed);
	});

	it("returns once the planned seed ends, at once when it already has", async () => {
		await publishRun({
			...buildRunEntry({
				sessionId: "wait-session",
				projectPrefix: "shop",
				projectName: "shop",
				root,
				isWorktree: false,
			}),
			seedPlanned: true,
			apps: [],
		});
		const waiting = wait("--seed", "--timeout=30");
		await patchRun("wait-session", { seed: seed("running") });
		await patchRun("wait-session", { seed: seed("succeeded") });
		expect(await waiting.exited).toBe(WAIT_EXIT.ok);

		const json = wait("--seed", "--json");
		expect(await json.exited).toBe(WAIT_EXIT.ok);
		const document = JSON.parse(await new Response(json.stdout).text());
		expect(document).toMatchObject({
			outcome: "succeeded",
			exitCode: 0,
			seed: { status: "succeeded", command: "pnpm -s seed" },
		});

		await patchRun("wait-session", { seed: seed("failed") });
		expect(await wait("--seed").exited).toBe(WAIT_EXIT.failed);

		await patchRun("wait-session", { seed: seed("running") });
		expect(await wait("--seed", "--timeout=1").exited).toBe(WAIT_EXIT.timeout);
	}, 15_000);

	it("exits 5 when the checkout has no run", () => {
		const other = tempDir("buncargo-wait-none-");
		writeFileSync(
			join(other, "package.json"),
			JSON.stringify({ workspaces: [] }),
		);
		const result = runCli(other, ["wait", "--seed", "--json"]);
		expect(result.exitCode).toBe(WAIT_EXIT.runEnded);
		expect(JSON.parse(result.stdout).outcome).toBe("run-ended");
	});

	it("refuses --seed with an app's flags, and --json with --hold", async () => {
		expect(await wait("--seed", "--app=platform").exited).toBe(
			WAIT_EXIT.failed,
		);
		expect(await wait("--app=platform", "--hold", "--json").exited).toBe(
			WAIT_EXIT.failed,
		);
	});
});

describe("wait --app --json", () => {
	it("prints WaitAppJson for health, warmed, step and timeout waits", async () => {
		await patchRun("wait-session", {
			apps: [{ name: "platform", status: "ready", warm: ["/login"] }],
			milestones: [
				{
					app: "platform",
					pid: process.pid,
					text: "warmed /login in 1.2s",
					at: new Date().toISOString(),
				},
			],
		});

		const health = wait("--app=platform", "--json", "--timeout=5");
		expect(await health.exited).toBe(WAIT_EXIT.ok);
		expect(JSON.parse(await new Response(health.stdout).text())).toMatchObject({
			version: 1,
			app: "platform",
			mode: "health",
			outcome: "ready",
			exitCode: 0,
		});

		const warmed = wait("--app=platform", "--warmed", "--json", "--timeout=5");
		expect(await warmed.exited).toBe(WAIT_EXIT.ok);
		const warmedDoc = JSON.parse(await new Response(warmed.stdout).text());
		expect(warmedDoc).toMatchObject({
			version: 1,
			app: "platform",
			mode: "warmed",
			outcome: "warmed",
			exitCode: 0,
			warm: ["/login"],
		});
		expect(warmedDoc.steps).toHaveLength(1);

		const step = wait(
			"--app=platform",
			"--step=warmed /login",
			"--since=1m",
			"--json",
			"--timeout=5",
		);
		expect(await step.exited).toBe(WAIT_EXIT.ok);
		expect(JSON.parse(await new Response(step.stdout).text())).toMatchObject({
			version: 1,
			app: "platform",
			mode: "step",
			outcome: "reached",
			exitCode: 0,
		});

		const timedOut = wait("--app=missing", "--json", "--timeout=1");
		expect(await timedOut.exited).toBe(WAIT_EXIT.timeout);
		expect(
			JSON.parse(await new Response(timedOut.stdout).text()),
		).toMatchObject({
			version: 1,
			app: "missing",
			mode: "health",
			outcome: "timed-out",
			exitCode: WAIT_EXIT.timeout,
		});
	}, 15_000);
});
