import { beforeEach, expect, it, setSystemTime, spyOn } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	buildRunEntry,
	describeRun,
	loadRuns,
	patchRun,
	publishRun,
	type RunAppStatus,
	type RunSeedEntry,
} from "../../core/run-registry";
import { getProjectStateDir } from "../../core/state-paths";
import { useTempDirs, useTempHome } from "../../core/test-env.testing";
import type { RestartJson } from "../json-documents";
import {
	type RestartReply,
	requestRestart,
	watchRestartRequests,
	withdrawRestartRequest,
} from "../restart-requests";
import {
	formatElapsed,
	RESTART_EXIT,
	restartApps,
	restartExit,
	rowAfterRequest,
	seedRerunVerdict,
} from "./restart";

useTempHome();
const tempDir = useTempDirs();
let root: string;

beforeEach(async () => {
	root = tempDir("buncargo-restart-root-");
	// This test process stands in for the `dev` run, so the entry is live.
	await publishRun({
		...buildRunEntry({
			sessionId: "restart-session",
			projectPrefix: "shop",
			projectName: "shop",
			root,
			isWorktree: false,
		}),
		apps: [
			{
				name: "api",
				port: 7100,
				url: "http://localhost:7100",
				loopbackUrl: "http://localhost:7100",
				status: "starting",
			},
		],
	});
	await patchRun("restart-session", {
		apps: [{ name: "api", pid: process.pid, status: "ready" }],
	});
});

// The run polls twice a second; a run that takes nothing is waited out quickly.
const DEV = { takenMs: 5_000, answerMs: 5_000, fallbackMs: 10 };
const NOBODY = { takenMs: 200, answerMs: 200, fallbackMs: 10 };
const request = () =>
	join(getProjectStateDir(root), "restart", "restart-session");
const apiRow = async () => (await loadRuns())[0]?.apps[0];
const restart = (names: string[], timeouts = DEV) =>
	restartApps(
		{
			root,
			session: undefined,
			names,
			json: false,
			wait: undefined,
			warmed: false,
		},
		timeouts,
	);

/** This test process answering as the `dev` run would. */
async function withRun(
	answer: (
		app: string,
		queued: () => void,
	) => RestartReply | Promise<RestartReply>,
	use: () => Promise<void>,
): Promise<void> {
	const stop = watchRestartRequests(
		root,
		"restart-session",
		async (app, queued) => answer(app, queued),
		() => true,
	);
	try {
		await use();
	} finally {
		stop();
	}
}

// It exited 0 with a warning whatever the run made of the request.
it.each([
	["0 once it replaced the app", "api", { status: "began" }, RESTART_EXIT.ok],
	[
		"3 when it refuses",
		"api",
		{ status: "not-ours", reason: "its process is not this run's" },
		RESTART_EXIT.refused,
	],
	[
		"1 when the replacement failed",
		"api",
		{ status: "failed", reason: "port 7100 is taken" },
		RESTART_EXIT.failed,
	],
	[
		"2 for an app it neither started nor left out",
		"nope",
		{ status: "not-ours", reason: 'this run started no app "nope"' },
		RESTART_EXIT.notFound,
	],
] satisfies [string, string, RestartReply, number][])(
	"exits %s, as the run answers",
	async (_case, app, answer, exit) => {
		await withRun(
			() => answer,
			async () => {
				expect(await restart([app])).toBe(exit);
				expect(existsSync(request())).toBe(false);
			},
		);
	},
);

it("exits 2 when no run of the checkout spawned apps", async () => {
	const elsewhere = tempDir("buncargo-restart-other-");
	const exit = await restartApps(
		{
			root: elsewhere,
			session: undefined,
			names: ["mobile"],
			json: false,
			wait: undefined,
			warmed: false,
		},
		NOBODY,
	);
	expect(exit).toBe(RESTART_EXIT.notFound);
});

it("asks the run to start an app it left out: 0 once the start began, 3 when it refuses", async () => {
	const asked: string[] = [];
	const answers: RestartReply[] = [
		{ status: "started", apps: ["api-worker", "mobile"] },
		{
			status: "refused",
			reason:
				"mobile needs redis, which this run did not start.\nEnd the run and start it with them.",
		},
	];
	await withRun(
		(app) => {
			asked.push(app);
			return answers.shift() ?? { status: "began" };
		},
		async () => {
			expect(await restart(["mobile"])).toBe(RESTART_EXIT.ok);
			expect(await restart(["mobile"])).toBe(RESTART_EXIT.refused);
		},
	);
	expect(asked).toEqual(["mobile", "mobile"]);
});

it("fans out multi-app restart in parallel and prints one JSON document with loopbackUrl", async () => {
	const printed: string[] = [];
	const spy = spyOn(console, "log").mockImplementation((line) => {
		printed.push(String(line));
	});
	const replyByApp: Record<string, RestartReply> = {
		api: { status: "began" },
		mobile: { status: "started", apps: ["metro", "mobile"] },
		search: {
			status: "refused",
			reason: "search is leased by another run.\nbuncargo stop --run=s2",
		},
	};
	const active = new Set<string>();
	let maxConcurrency = 0;
	try {
		await withRun(
			async (app) => {
				active.add(app);
				maxConcurrency = Math.max(maxConcurrency, active.size);
				await Bun.sleep(40);
				active.delete(app);
				return replyByApp[app] ?? { status: "began" };
			},
			async () => {
				const exit = await restartApps(
					{
						root,
						session: undefined,
						names: ["api", "mobile", "search"],
						json: true,
						wait: undefined,
						warmed: false,
					},
					DEV,
				);
				expect(exit).toBe(RESTART_EXIT.refused);
			},
		);
	} finally {
		spy.mockRestore();
	}

	expect(maxConcurrency).toBeGreaterThan(1);
	expect(printed).toHaveLength(1);
	const document: RestartJson = JSON.parse(printed[0] ?? "");
	expect(document).toEqual({
		version: 1,
		exitCode: RESTART_EXIT.refused,
		results: [
			{
				app: "api",
				outcome: "restarted",
				message: "Restarted api.",
				hints: [],
				loopbackUrl: "http://localhost:7100",
			},
			{
				app: "mobile",
				outcome: "started",
				message: `Started metro, mobile in the run (pid ${process.pid}).`,
				hints: [],
				apps: ["metro", "mobile"],
			},
			{
				app: "search",
				outcome: "refused",
				message:
					"The run did not start search: search is leased by another run.",
				hints: ["buncargo stop --run=s2"],
			},
		],
	});
});

it("asks for --run when several runs of the checkout could start a left-out app", async () => {
	await publishRun({
		...buildRunEntry({
			sessionId: "second-session",
			projectPrefix: "shop",
			projectName: "shop",
			root,
			isWorktree: false,
		}),
		apps: [
			{
				name: "web",
				port: 7200,
				url: "http://localhost:7200",
				loopbackUrl: "http://localhost:7200",
				status: "starting",
			},
		],
	});
	await patchRun("second-session", {
		apps: [{ name: "web", pid: process.pid, status: "ready" }],
	});

	expect(await restart(["mobile"], NOBODY)).toBe(RESTART_EXIT.failed);
	expect(existsSync(request())).toBe(false);
});

it("exits 3 and withdraws the request when the run takes none, leaving its row alone", async () => {
	// A library `start()` records its apps' pids but reads no requests. The
	// command marked the row `starting` for good, so `wait --app` hung and
	// the menu bar showed the app starting.
	expect(await restart(["api"], NOBODY)).toBe(RESTART_EXIT.refused);
	expect((await apiRow())?.status).toBe("ready");
	expect(existsSync(request())).toBe(false);
});

it("withdraws only its own request", () => {
	requestRestart(root, "restart-session", "web");
	const api = requestRestart(root, "restart-session", "api");
	withdrawRestartRequest(root, "restart-session", api);
	const left = readFileSync(request(), "utf8").trim().split("\n");
	expect(left.map((line) => JSON.parse(line).app)).toEqual(["web"]);
});

/** What `restartApps` prints with `--json`, parsed. */
async function restartJson(
	names: string[],
	wait: number | undefined,
	stderr: string[] = [],
): Promise<RestartJson> {
	const printed: string[] = [];
	const spy = spyOn(console, "log").mockImplementation((line) => {
		printed.push(String(line));
	});
	const errors = spyOn(console, "error").mockImplementation((line) => {
		stderr.push(String(line));
	});
	try {
		await restartApps(
			{ root, session: undefined, names, json: true, wait, warmed: false },
			DEV,
		);
	} finally {
		spy.mockRestore();
		errors.mockRestore();
	}
	return JSON.parse(printed[0] ?? "");
}

/** A pid per replacement: `--wait` reads only a process newer than the one it replaced. */
let nextPid = process.pid;

/**
 * The run replacing api with a new process, which then comes up as `status`:
 * answered first, its row patched after, as the run's queued patches land.
 * `then` runs once the row says so.
 */
const replaceApi =
	(
		status: "ready" | "failed",
		reply: RestartReply = { status: "began" },
		then: () => Promise<void> = async () => {},
	) =>
	async () => {
		nextPid += 1;
		const pid = nextPid;
		setImmediate(async () => {
			await patchRun("restart-session", { restarting: ["api"] });
			await patchRun("restart-session", { apps: [{ name: "api", pid }] });
			await patchRun("restart-session", { apps: [{ name: "api", status }] });
			await then();
		});
		return reply;
	};

const seedState = (
	status: "running" | "succeeded" | "failed",
	rerunAfter?: string[],
) => ({
	status,
	command: "pnpm -s seed",
	startedAt: new Date().toISOString(),
	...(rerunAfter ? { rerunAfter } : {}),
});

it("--wait returns once the new process is ready, and exits 4 when it failed", async () => {
	await withRun(replaceApi("ready"), async () => {
		const document = await restartJson(["api"], 0);
		expect(document.exitCode).toBe(RESTART_EXIT.ok);
		expect(document.results[0]?.wait).toMatchObject({ app: "ready" });
	});
	await withRun(replaceApi("failed"), async () => {
		const document = await restartJson(["api"], 0);
		expect(document.exitCode).toBe(RESTART_EXIT.notReady);
		expect(document.results[0]?.wait).toMatchObject({ app: "failed" });
	});
});

it("--wait exits 5 when the app is not ready within --timeout", async () => {
	await withRun(
		async () => {
			await patchRun("restart-session", { restarting: ["api"] });
			return { status: "began" };
		},
		async () => {
			const document = await restartJson(["api"], 1);
			expect(document.exitCode).toBe(RESTART_EXIT.timedOut);
			expect(document.results[0]?.wait).toEqual({ app: "timed-out" });
		},
	);
});

// An emulator without persistence comes back empty: the run reruns the seed,
// and `--wait` is done only once that has ended.
it("--wait follows the seed the run reruns after the restart", async () => {
	const reseed: RestartReply = { status: "began", reseed: "pnpm -s seed" };
	// The run's own seed ended before the request: never the one waited for.
	await patchRun("restart-session", { seed: seedState("succeeded") });
	const rerun = (status: "succeeded" | "failed") =>
		replaceApi("ready", reseed, async () => {
			const seed = seedState("running", ["api"]);
			await patchRun("restart-session", { seed });
			await patchRun("restart-session", {
				seed: { ...seed, status, durationMs: 5 },
			});
		});

	await withRun(rerun("succeeded"), async () => {
		const document = await restartJson(["api"], 0);
		expect(document.exitCode).toBe(RESTART_EXIT.ok);
		expect(document.results[0]).toMatchObject({
			outcome: "restarted",
			reseed: "pnpm -s seed",
			wait: { app: "ready", seed: "succeeded" },
		});
		expect(document.results[0]?.message).toContain(
			"runs the seed (pnpm -s seed) once it is ready",
		);
	});
	// The second request shares the previous seed's millisecond. Its own
	// rerun starts later, after the replacement is ready.
	const previous = (await loadRuns())[0].seed;
	if (!previous) throw new Error("Missing first seed rerun");
	setSystemTime(new Date(previous.startedAt));
	try {
		await withRun(
			async () => {
				setSystemTime(new Date(Date.parse(previous.startedAt) + 1));
				return rerun("failed")();
			},
			async () => {
				const document = await restartJson(["api"], 1);
				expect(document.exitCode).toBe(RESTART_EXIT.seedFailed);
				expect(document.results[0]?.wait).toMatchObject({
					app: "ready",
					seed: "failed",
				});
			},
		);
	} finally {
		setSystemTime();
	}
});

// Right after `dev --detach` returned, the run refused a left-out app until
// its seed was done, and the command gave up after 10 s.
it("waits while the run queues a start behind its startup, and says so", async () => {
	await patchRun("restart-session", { seed: seedState("running") });
	const startup = Promise.withResolvers<void>();
	await withRun(
		async (_app, queued) => {
			queued();
			await startup.promise;
			return { status: "started", apps: ["frontend"] };
		},
		async () => {
			const printed: string[] = [];
			const spy = spyOn(console, "log").mockImplementation((line) => {
				printed.push(String(line));
				// The command said it waits: the startup may end now.
				if (String(line).includes("is still starting")) startup.resolve();
			});
			try {
				const exit = await restartApps(
					{
						root,
						session: undefined,
						names: ["frontend"],
						json: false,
						wait: undefined,
						warmed: false,
					},
					{ ...DEV, answerMs: 0 },
				);
				expect(exit).toBe(RESTART_EXIT.ok);
			} finally {
				spy.mockRestore();
			}
			expect(printed.join("\n")).toContain(
				"once its startup (the seed, pnpm -s seed) was done",
			);
		},
	);
});

it("rejects --timeout without --wait", async () => {
	const { restartCommand } = await import("./restart");
	expect(() =>
		restartCommand.run({
			values: { json: false, wait: false, timeout: "5" },
			positionals: ["api"],
		} as never),
	).toThrow("--timeout needs --wait");
});

it("reads a row as the request's only once it shows the new process", () => {
	const seen = { before: 41, comingUp: false };
	const row = (pid: number | undefined, status: RunAppStatus) => ({
		name: "api",
		pid,
		status,
	});
	// The replaced process, its `restarting` mark not landed or landed.
	expect(rowAfterRequest(row(41, "ready"), seen)).toBeUndefined();
	expect(rowAfterRequest(row(41, "starting"), seen)).toBeUndefined();
	expect(rowAfterRequest(row(42, "ready"), seen)).toMatchObject({ pid: 42 });

	// Never spawned: how the last attempt ended counts only once it came up.
	const fresh = { before: undefined, comingUp: false };
	expect(rowAfterRequest(row(undefined, "failed"), fresh)).toBeUndefined();
	expect(rowAfterRequest(row(undefined, "starting"), fresh)).toBeDefined();
	expect(rowAfterRequest(row(undefined, "failed"), fresh)).toBeDefined();
});

it("waits for the seed that follows this restart, not an earlier or another one", () => {
	const since = "2026-11-29T10:00:00.000Z";
	const seed = (startedAt: string, rest: Partial<RunSeedEntry> = {}) => ({
		status: "succeeded" as const,
		command: "pnpm -s seed",
		startedAt,
		...rest,
	});
	const later = "2026-11-29T10:00:01.000Z";
	expect(seedRerunVerdict(undefined, since, "api")).toBe("pending");
	expect(seedRerunVerdict(seed("2026-11-29T09:59:00.000Z"), since, "api")).toBe(
		"pending",
	);
	expect(
		seedRerunVerdict(seed(later, { status: "running" }), since, "api"),
	).toBe("pending");
	expect(
		seedRerunVerdict(seed(later, { rerunAfter: ["firebase"] }), since, "api"),
	).toBe("pending");
	expect(
		seedRerunVerdict(seed(later, { rerunAfter: ["api"] }), since, "api"),
	).toBe("succeeded");
	expect(
		seedRerunVerdict(seed(later, { status: "failed" }), since, "api"),
	).toBe("failed");
});

it("maps each answer and what --wait saw to one exit code", () => {
	const base = { app: "api", message: "", hints: [] };
	const restarted = { ...base, outcome: "restarted" as const };
	expect(restartExit({ ...base, outcome: "refused" })).toBe(
		RESTART_EXIT.refused,
	);
	expect(restartExit(restarted)).toBe(RESTART_EXIT.ok);
	expect(restartExit({ ...restarted, wait: { app: "ready" } })).toBe(
		RESTART_EXIT.ok,
	);
	expect(restartExit({ ...restarted, wait: { app: "stopped" } })).toBe(
		RESTART_EXIT.notReady,
	);
	expect(restartExit({ ...restarted, wait: { app: "run-ended" } })).toBe(
		RESTART_EXIT.notReady,
	);
	expect(restartExit({ ...restarted, wait: { app: "timed-out" } })).toBe(
		RESTART_EXIT.timedOut,
	);
	expect(
		restartExit({ ...restarted, wait: { app: "ready", seed: "failed" } }),
	).toBe(RESTART_EXIT.seedFailed);
	expect(
		restartExit({ ...restarted, wait: { app: "ready", seed: "timed-out" } }),
	).toBe(RESTART_EXIT.timedOut);
	expect(
		restartExit({ ...restarted, wait: { app: "ready", seed: "run-ended" } }),
	).toBe(RESTART_EXIT.notReady);
});

it("--timeout bounds a start the run queued behind its startup: exit 5", async () => {
	await withRun(
		(_app, queued) => {
			queued();
			return new Promise<RestartReply>(() => {});
		},
		async () => {
			const document = await restartJson(["frontend"], 1);
			expect(document.exitCode).toBe(RESTART_EXIT.timedOut);
			expect(document.results[0]).toMatchObject({
				outcome: "started",
				queued: true,
				wait: { app: "timed-out" },
			});
		},
	);
});

it("--wait returns at once for a reactive task, which has no row to read", async () => {
	await withRun(
		() => ({ status: "began" }),
		async () => {
			const document = await restartJson(["codegen"], 0);
			expect(document.exitCode).toBe(RESTART_EXIT.ok);
			expect(document.results[0]?.wait).toBeUndefined();
		},
	);
});

// `restart firebase --wait` took 1 min 42 s and printed nothing between
// "Restarted" and "ready": each step now shows as the run records it.
it("--wait reports each step of the restart as it sees it, timed from the request", async () => {
	// Each request at its own frozen time: one's seed rerun is not the next's.
	let requested = Date.UTC(2026, 10, 30, 12, 0, 0);
	const at = (ms: number) => new Date(requested + ms).toISOString();
	setSystemTime(new Date(requested));
	// The run's patches, in its order: the new process, a step it printed,
	// ready, then the seed rerun.
	const replaceWithSteps = async (): Promise<RestartReply> => {
		nextPid += 1;
		const pid = nextPid;
		setImmediate(async () => {
			await patchRun("restart-session", { restarting: ["api"] });
			await patchRun("restart-session", { apps: [{ name: "api", pid }] });
			await patchRun("restart-session", {
				milestones: [
					{ app: "api", pid, text: "functions loaded: 122", at: at(2_500) },
				],
			});
			await patchRun("restart-session", {
				apps: [{ name: "api", status: "ready" }],
			});
			await patchRun("restart-session", {
				seed: { ...seedState("running", ["api"]), startedAt: at(9_000) },
			});
			await patchRun("restart-session", {
				seed: {
					...seedState("succeeded", ["api"]),
					startedAt: at(9_000),
					durationMs: 4_000,
				},
			});
		});
		return { status: "began", reseed: "pnpm -s seed" };
	};

	try {
		await withRun(replaceWithSteps, async () => {
			const errors: string[] = [];
			const document = await restartJson(["api"], 0, errors);
			expect(document.exitCode).toBe(RESTART_EXIT.ok);
			const steps = document.results[0]?.wait?.steps ?? [];
			expect(steps.map(({ step }) => step)).toEqual([
				"spawned",
				"milestone",
				"ready",
				"seed-started",
				"seed-ended",
			]);
			expect(steps[0]?.text).toBe(`api started (pid ${nextPid})`);
			expect(steps.slice(1)).toEqual([
				{ step: "milestone", text: "functions loaded: 122", elapsedMs: 2_500 },
				{ step: "ready", text: "api is ready", elapsedMs: 0 },
				{
					step: "seed-started",
					text: "The seed rerun (pnpm -s seed) started",
					elapsedMs: 9_000,
				},
				{
					step: "seed-ended",
					text: "The seed rerun (pnpm -s seed) succeeded",
					elapsedMs: 13_000,
				},
			]);
			// Beside the document, on stderr: what happened so far, as it did.
			expect(errors.join("\n")).toContain("api: functions loaded: 122 (+2.5s)");
		});

		// Without --json: the same steps as lines, and the verdicts with their time.
		requested += 60_000;
		setSystemTime(new Date(requested));
		await withRun(replaceWithSteps, async () => {
			const printed: string[] = [];
			const spy = spyOn(console, "log").mockImplementation((line) => {
				printed.push(String(line));
			});
			try {
				const exit = await restartApps(
					{
						root,
						session: undefined,
						names: ["api"],
						json: false,
						wait: 0,
						warmed: false,
					},
					DEV,
				);
				expect(exit).toBe(RESTART_EXIT.ok);
			} finally {
				spy.mockRestore();
			}
			const text = printed.join("\n");
			expect(text).toContain(`api started (pid ${nextPid}) (+0.0s)`);
			expect(text).toContain("api: functions loaded: 122 (+2.5s)");
			expect(text).toContain("The seed rerun (pnpm -s seed) started (+9.0s)");
			expect(text).toContain(
				"The seed rerun (pnpm -s seed) finished (+13.0s).",
			);
		});
	} finally {
		setSystemTime();
	}
});

it("formats how long after the request a step came", () => {
	expect(formatElapsed(0)).toBe("+0.0s");
	expect(formatElapsed(102_450)).toBe("+102.5s");
	expect(formatElapsed(-5)).toBe("+0.0s");
});

it("prints and includes the app URL when starting or restarting a server app", async () => {
	await patchRun("restart-session", {
		apps: [{ name: "api", openUrl: "https://api.shop.localhost" }],
	});

	const startedUrl = "http://worker.tail.ts.net:21600";
	const startFrontend = async (app: string): Promise<RestartReply> => {
		if (app === "frontend") {
			const existing = (await loadRuns())[0];
			if (existing) {
				await describeRun({
					...existing,
					apps: [
						...existing.apps,
						{
							name: "frontend",
							port: 21600,
							url: startedUrl,
							loopbackUrl: "http://localhost:21600",
							openUrl: startedUrl,
							status: "starting",
						},
					],
				});
			}
			return { status: "started", apps: ["frontend"] };
		}
		return { status: "began" };
	};

	await withRun(startFrontend, async () => {
		const lines: string[] = [];
		const spy = spyOn(console, "log").mockImplementation((line) => {
			lines.push(String(line));
		});
		try {
			expect(await restart(["frontend"])).toBe(RESTART_EXIT.ok);
			expect(await restart(["api"])).toBe(RESTART_EXIT.ok);
		} finally {
			spy.mockRestore();
		}

		expect(lines).toEqual([
			expect.stringContaining(
				`Started frontend in the run (pid ${process.pid}).`,
			),
			`     ${startedUrl}`,
			expect.stringContaining("Restarted api."),
			"     https://api.shop.localhost",
		]);
	});

	await withRun(
		(app) =>
			app === "frontend"
				? { status: "started", apps: ["frontend"] }
				: { status: "began" },
		async () => {
			const printed: string[] = [];
			const spy = spyOn(console, "log").mockImplementation((line) => {
				printed.push(String(line));
			});
			try {
				const exit = await restartApps(
					{
						root,
						session: undefined,
						names: ["frontend", "api"],
						json: true,
						wait: undefined,
						warmed: false,
					},
					DEV,
				);
				expect(exit).toBe(RESTART_EXIT.ok);
			} finally {
				spy.mockRestore();
			}
			const document: RestartJson = JSON.parse(printed[0] ?? "");
			expect(document.results[0]?.url).toBe(startedUrl);
			expect(document.results[0]?.urls).toBeUndefined();
			expect(document.results[1]?.url).toBe("https://api.shop.localhost");
		},
	);
});

it("prints URLs for each server app on a transitive start and skips portless workers", async () => {
	const existing = (await loadRuns())[0];
	if (existing) {
		await describeRun({
			...existing,
			apps: [
				...existing.apps,
				{
					name: "metro",
					port: 8081,
					url: "http://localhost:8081",
					loopbackUrl: "http://localhost:8081",
					openUrl: "http://localhost:8081",
					status: "starting",
				},
				{
					name: "mobile",
					port: 8082,
					url: "http://localhost:8082",
					loopbackUrl: "http://localhost:8082",
					openUrl: "http://localhost:8082",
					status: "starting",
				},
				{
					name: "jobs",
					kind: "worker",
					status: "starting",
				},
			],
		});
	}

	await withRun(
		(app) =>
			app === "mobile"
				? { status: "started", apps: ["jobs", "metro", "mobile"] }
				: { status: "started", apps: ["jobs"] },
		async () => {
			const lines: string[] = [];
			const spy = spyOn(console, "log").mockImplementation((line) => {
				lines.push(String(line));
			});
			try {
				expect(await restart(["mobile"])).toBe(RESTART_EXIT.ok);
				expect(await restart(["jobs"])).toBe(RESTART_EXIT.ok);
			} finally {
				spy.mockRestore();
			}
			expect(lines).toEqual([
				expect.stringContaining("Started jobs, metro, mobile in the run"),
				"     metro   http://localhost:8081",
				"     mobile  http://localhost:8082",
				expect.stringContaining("Started jobs in the run"),
			]);

			const jsonLines: string[] = [];
			const jsonSpy = spyOn(console, "log").mockImplementation((line) => {
				jsonLines.push(String(line));
			});
			try {
				expect(
					await restartApps(
						{
							root,
							session: undefined,
							names: ["mobile", "jobs"],
							json: true,
							wait: undefined,
							warmed: false,
						},
						DEV,
					),
				).toBe(RESTART_EXIT.ok);
			} finally {
				jsonSpy.mockRestore();
			}
			const document: RestartJson = JSON.parse(jsonLines[0] ?? "");
			expect(document.results[0]?.url).toBe("http://localhost:8082");
			expect(document.results[0]?.urls).toEqual({
				metro: "http://localhost:8081",
				mobile: "http://localhost:8082",
			});
			expect(document.results[1]?.url).toBeUndefined();
			expect(document.results[1]?.urls).toBeUndefined();
		},
	);
});

it("prints and records a URL that arrives while --wait waits for readiness", async () => {
	await withRun(
		() => {
			setTimeout(() => {
				void patchRun("restart-session", {
					apps: [
						{
							name: "api",
							pid: process.pid + 1,
							status: "ready",
							openUrl: "https://captured.example.test",
						},
					],
				});
			}, 15);
			return { status: "began" };
		},
		async () => {
			const lines: string[] = [];
			const spy = spyOn(console, "log").mockImplementation((line) => {
				lines.push(String(line));
			});
			try {
				const exit = await restartApps(
					{
						root,
						session: undefined,
						names: ["api"],
						json: false,
						wait: 5,
						warmed: false,
					},
					DEV,
				);
				expect(exit).toBe(RESTART_EXIT.ok);
			} finally {
				spy.mockRestore();
			}
			expect(lines).toContain("     https://captured.example.test");
		},
	);
});

it("--wait --warmed waits for warm paths and maps warmed outcomes to exit codes", async () => {
	const baseResult = {
		app: "frontend",
		outcome: "restarted" as const,
		message: "Restarted frontend.",
		hints: [],
	};
	expect(
		restartExit({ ...baseResult, wait: { app: "ready", warmed: "warmed" } }),
	).toBe(RESTART_EXIT.ok);
	expect(
		restartExit({ ...baseResult, wait: { app: "ready", warmed: "no-warm" } }),
	).toBe(RESTART_EXIT.ok);
	expect(
		restartExit({ ...baseResult, wait: { app: "ready", warmed: "failed" } }),
	).toBe(RESTART_EXIT.notReady);
	expect(
		restartExit({ ...baseResult, wait: { app: "ready", warmed: "timed-out" } }),
	).toBe(RESTART_EXIT.timedOut);

	const replaceAndWarm = async (): Promise<RestartReply> => {
		nextPid += 1;
		const pid = nextPid;
		setImmediate(async () => {
			await patchRun("restart-session", { restarting: ["api"] });
			await patchRun("restart-session", {
				apps: [{ name: "api", pid, status: "ready", warm: ["/login", "/app"] }],
			});
			const now = new Date().toISOString();
			await patchRun("restart-session", {
				milestones: [
					{ app: "api", pid, text: "warmed /login in 1.1s", at: now },
					{ app: "api", pid, text: "warmed /app in 0.8s", at: now },
				],
			});
		});
		return { status: "began" };
	};

	const printed: string[] = [];
	const logSpy = spyOn(console, "log").mockImplementation((line) => {
		printed.push(String(line));
	});
	const errSpy = spyOn(console, "error").mockImplementation(() => {});
	try {
		await withRun(replaceAndWarm, async () => {
			const exit = await restartApps(
				{
					root,
					session: undefined,
					names: ["api"],
					json: true,
					wait: 10,
					warmed: true,
				},
				DEV,
			);
			expect(exit).toBe(RESTART_EXIT.ok);
		});
	} finally {
		logSpy.mockRestore();
		errSpy.mockRestore();
	}

	const document = JSON.parse(printed[0] ?? "") as RestartJson;
	expect(document.results[0]?.wait?.app).toBe("ready");
	expect(document.results[0]?.wait?.warmed).toBe("warmed");
	expect(document.results[0]?.wait?.steps?.map((s) => s.step)).toContain(
		"warmed",
	);
});
