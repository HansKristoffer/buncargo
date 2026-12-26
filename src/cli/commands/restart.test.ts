import { beforeEach, expect, it, setSystemTime, spyOn } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	describeRun,
	loadRuns,
	patchRun,
	publishRun,
	type RunAppEntry,
	type RunAppStatus,
	type RunSeedEntry,
} from "../../core/run-registry";
import { ownRunEntry } from "../../core/run-registry.testing";
import { getProjectStateDir } from "../../core/state-paths";
import { useTempDirs, useTempHome } from "../../core/test-env.testing";
import type { RestartJson, RestartResultJson } from "../json-documents";
import {
	type RestartReply,
	requestRestart,
	watchRestartRequests,
	withdrawRestartRequest,
} from "../restart-requests";
import {
	RESTART_EXIT,
	restartApps,
	restartCommand,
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
		...ownRunEntry({
			sessionId: "restart-session",
			projectPrefix: "shop",
			projectName: "shop",
			root,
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
	await patch({
		apps: [{ name: "api", pid: process.pid, status: "ready" }],
	});
});

// The run polls twice a second; a run that takes nothing is waited out quickly.
const DEV = { takenMs: 5_000, answerMs: 5_000, fallbackMs: 10 };
const NOBODY = { takenMs: 200, answerMs: 200, fallbackMs: 10 };
const request = () =>
	join(getProjectStateDir(root), "restart", "restart-session");
const apiRow = async () => (await loadRuns())[0]?.apps[0];
const patch = (changes: Parameters<typeof patchRun>[1]) =>
	patchRun("restart-session", changes);

/** Adds `apps` to the run's entry. */
async function addApps(...apps: RunAppEntry[]): Promise<void> {
	const [run] = await loadRuns();
	await describeRun({ ...run, apps: [...run.apps, ...apps] });
}

/** `restartApps` on this checkout: its exit code and what it printed. */
async function restart(
	names: string[],
	{
		timeouts = DEV,
		onLine,
		...input
	}: Partial<Parameters<typeof restartApps>[0]> & {
		timeouts?: typeof DEV;
		onLine?: (line: string) => void;
	} = {},
) {
	const stdout: string[] = [];
	const stderr: string[] = [];
	const log = spyOn(console, "log").mockImplementation((line) => {
		stdout.push(String(line));
		onLine?.(String(line));
	});
	const error = spyOn(console, "error").mockImplementation((line) => {
		stderr.push(String(line));
	});
	try {
		const exit = await restartApps(
			{
				root,
				session: undefined,
				names,
				json: false,
				wait: undefined,
				warmed: false,
				...input,
			},
			timeouts,
		);
		return { exit, stdout, stderr };
	} finally {
		log.mockRestore();
		error.mockRestore();
	}
}

/** The one document `restart --json` prints, whose `exitCode` is its exit. */
async function restartJson(
	names: string[],
	options: Parameters<typeof restart>[1] = {},
) {
	const { exit, stdout, stderr } = await restart(names, {
		json: true,
		...options,
	});
	expect(stdout).toHaveLength(1);
	const document: RestartJson = JSON.parse(stdout[0]);
	expect(document.exitCode).toBe(exit);
	return { ...document, stderr };
}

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
				expect((await restart([app])).exit).toBe(exit);
				expect(existsSync(request())).toBe(false);
			},
		);
	},
);

it("exits 2 when no run of the checkout spawned apps", async () => {
	const elsewhere = tempDir("buncargo-restart-other-");
	const { exit } = await restart(["mobile"], {
		root: elsewhere,
		timeouts: NOBODY,
	});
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
			expect((await restart(["mobile"])).exit).toBe(RESTART_EXIT.ok);
			expect((await restart(["mobile"])).exit).toBe(RESTART_EXIT.refused);
		},
	);
	expect(asked).toEqual(["mobile", "mobile"]);
});

it("fans out multi-app restart in parallel and prints one JSON document with loopbackUrl", async () => {
	const replyByApp: Record<string, RestartReply> = {
		api: { status: "began" },
		mobile: { status: "started", apps: ["metro", "mobile"] },
		search: {
			status: "refused",
			reason: "search is leased by another run.\nbuncargo stop --run=s2",
		},
	};
	const active = new Set<string>();
	const allAsked = Promise.withResolvers<void>();
	await withRun(
		async (app) => {
			active.add(app);
			if (active.size === 3) allAsked.resolve();
			await allAsked.promise;
			return replyByApp[app];
		},
		async () => {
			const { stderr: _, ...document } = await restartJson([
				"api",
				"mobile",
				"search",
			]);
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
		},
	);
});

it("asks for --run when several runs of the checkout could start a left-out app", async () => {
	await publishRun({
		...ownRunEntry({
			sessionId: "second-session",
			projectPrefix: "shop",
			projectName: "shop",
			root,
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

	const { exit } = await restart(["mobile"], { timeouts: NOBODY });
	expect(exit).toBe(RESTART_EXIT.failed);
	expect(existsSync(request())).toBe(false);
});

it("exits 3 and withdraws the request when the run takes none, leaving its row alone", async () => {
	// A library `start()` records its apps' pids but reads no requests.
	const { exit } = await restart(["api"], { timeouts: NOBODY });
	expect(exit).toBe(RESTART_EXIT.refused);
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
			await patch({ restarting: ["api"] });
			await patch({ apps: [{ name: "api", pid }] });
			await patch({ apps: [{ name: "api", status }] });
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
		const document = await restartJson(["api"], { wait: 0 });
		expect(document.exitCode).toBe(RESTART_EXIT.ok);
		expect(document.results[0]?.wait).toMatchObject({ app: "ready" });
	});
	await withRun(replaceApi("failed"), async () => {
		const document = await restartJson(["api"], { wait: 0 });
		expect(document.exitCode).toBe(RESTART_EXIT.notReady);
		expect(document.results[0]?.wait).toMatchObject({ app: "failed" });
	});
});

it("--wait exits 5 when the app is not ready within --timeout", async () => {
	await withRun(
		async () => {
			await patch({ restarting: ["api"] });
			return { status: "began" };
		},
		async () => {
			const document = await restartJson(["api"], { wait: 0.05 });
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
	await patch({ seed: seedState("succeeded") });
	const rerun = (status: "succeeded" | "failed") =>
		replaceApi("ready", reseed, async () => {
			const seed = seedState("running", ["api"]);
			await patch({ seed });
			await patch({
				seed: { ...seed, status, durationMs: 5 },
			});
		});

	await withRun(rerun("succeeded"), async () => {
		const document = await restartJson(["api"], { wait: 0 });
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
				const document = await restartJson(["api"], { wait: 1 });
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

it("waits while the run queues a start behind its startup, and says so", async () => {
	await patch({ seed: seedState("running") });
	const startup = Promise.withResolvers<void>();
	await withRun(
		async (_app, queued) => {
			queued();
			await startup.promise;
			return { status: "started", apps: ["frontend"] };
		},
		async () => {
			const { exit, stdout } = await restart(["frontend"], {
				timeouts: { ...DEV, answerMs: 0 },
				// The command said it waits: the startup may end now.
				onLine: (line) => {
					if (line.includes("is still starting")) startup.resolve();
				},
			});
			expect(exit).toBe(RESTART_EXIT.ok);
			expect(stdout.join("\n")).toContain(
				"once its startup (the seed, pnpm -s seed) was done",
			);
		},
	);
});

it("rejects --timeout without --wait", () => {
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

it.each([
	["refused", undefined, RESTART_EXIT.refused],
	["restarted", undefined, RESTART_EXIT.ok],
	["restarted", { app: "ready" }, RESTART_EXIT.ok],
	["restarted", { app: "stopped" }, RESTART_EXIT.notReady],
	["restarted", { app: "run-ended" }, RESTART_EXIT.notReady],
	["restarted", { app: "timed-out" }, RESTART_EXIT.timedOut],
	["restarted", { app: "ready", seed: "failed" }, RESTART_EXIT.seedFailed],
	["restarted", { app: "ready", seed: "timed-out" }, RESTART_EXIT.timedOut],
	["restarted", { app: "ready", seed: "run-ended" }, RESTART_EXIT.notReady],
	["restarted", { app: "ready", warmed: "warmed" }, RESTART_EXIT.ok],
	["restarted", { app: "ready", warmed: "no-warm" }, RESTART_EXIT.ok],
	["restarted", { app: "ready", warmed: "failed" }, RESTART_EXIT.notReady],
	["restarted", { app: "ready", warmed: "timed-out" }, RESTART_EXIT.timedOut],
] satisfies [
	RestartResultJson["outcome"],
	RestartResultJson["wait"],
	number,
][])("maps %s and what --wait saw (%j) to exit %i", (outcome, wait, exit) => {
	const result = { app: "api", outcome, message: "", hints: [], wait };
	expect(restartExit(result)).toBe(exit);
});

it("--timeout bounds a start the run queued behind its startup: exit 5", async () => {
	await withRun(
		(_app, queued) => {
			queued();
			return new Promise<RestartReply>(() => {});
		},
		async () => {
			const document = await restartJson(["frontend"], { wait: 0.05 });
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
			const document = await restartJson(["codegen"], { wait: 0 });
			expect(document.exitCode).toBe(RESTART_EXIT.ok);
			expect(document.results[0]?.wait).toBeUndefined();
		},
	);
});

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
			await patch({ restarting: ["api"] });
			await patch({ apps: [{ name: "api", pid }] });
			await patch({
				milestones: [
					{ app: "api", pid, text: "functions loaded: 122", at: at(2_500) },
				],
			});
			await patch({
				apps: [{ name: "api", status: "ready" }],
			});
			await patch({
				seed: { ...seedState("running", ["api"]), startedAt: at(9_000) },
			});
			await patch({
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
			const document = await restartJson(["api"], { wait: 0 });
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
			expect(document.stderr.join("\n")).toContain(
				"api: functions loaded: 122 (+2.5s)",
			);
		});

		// Without --json: the same steps as lines, and the verdicts with their time.
		requested += 60_000;
		setSystemTime(new Date(requested));
		await withRun(replaceWithSteps, async () => {
			const { exit, stdout } = await restart(["api"], { wait: 0 });
			expect(exit).toBe(RESTART_EXIT.ok);
			const text = stdout.join("\n");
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

it("prints and includes the app URL when starting or restarting a server app", async () => {
	await patch({
		apps: [{ name: "api", openUrl: "https://api.shop.localhost" }],
	});

	const startedUrl = "http://worker.tail.ts.net:21600";
	const startFrontend = async (app: string): Promise<RestartReply> => {
		if (app === "frontend") {
			await addApps({
				name: "frontend",
				port: 21600,
				url: startedUrl,
				loopbackUrl: "http://localhost:21600",
				openUrl: startedUrl,
				status: "starting",
			});
			return { status: "started", apps: ["frontend"] };
		}
		return { status: "began" };
	};

	await withRun(startFrontend, async () => {
		const frontend = await restart(["frontend"]);
		const api = await restart(["api"]);
		expect([frontend.exit, api.exit]).toEqual([
			RESTART_EXIT.ok,
			RESTART_EXIT.ok,
		]);
		expect([...frontend.stdout, ...api.stdout]).toEqual([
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
			const document = await restartJson(["frontend", "api"]);
			expect(document.exitCode).toBe(RESTART_EXIT.ok);
			expect(document.results[0]?.url).toBe(startedUrl);
			expect(document.results[0]?.urls).toBeUndefined();
			expect(document.results[1]?.url).toBe("https://api.shop.localhost");
		},
	);
});

it("prints URLs for each server app on a transitive start and skips portless workers", async () => {
	const server = (name: string, port: number) => {
		const url = `http://localhost:${port}`;
		const status = "starting" as const;
		return { name, port, url, loopbackUrl: url, openUrl: url, status };
	};
	await addApps(server("metro", 8081), server("mobile", 8082), {
		name: "jobs",
		kind: "worker",
		status: "starting",
	});

	await withRun(
		(app) =>
			app === "mobile"
				? { status: "started", apps: ["jobs", "metro", "mobile"] }
				: { status: "started", apps: ["jobs"] },
		async () => {
			const mobile = await restart(["mobile"]);
			const jobs = await restart(["jobs"]);
			expect([mobile.exit, jobs.exit]).toEqual([
				RESTART_EXIT.ok,
				RESTART_EXIT.ok,
			]);
			expect([...mobile.stdout, ...jobs.stdout]).toEqual([
				expect.stringContaining("Started jobs, metro, mobile in the run"),
				"     metro   http://localhost:8081",
				"     mobile  http://localhost:8082",
				expect.stringContaining("Started jobs in the run"),
			]);

			const document = await restartJson(["mobile", "jobs"]);
			expect(document.exitCode).toBe(RESTART_EXIT.ok);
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
		() => ({ status: "began" }),
		async () => {
			const { exit, stdout } = await restart(["api"], {
				wait: 5,
				onLine: (line) => {
					if (!line.includes("Restarted api.")) return;
					void patch({
						apps: [
							{
								name: "api",
								pid: process.pid + 1,
								status: "ready",
								openUrl: "https://captured.example.test",
							},
						],
					});
				},
			});
			expect(exit).toBe(RESTART_EXIT.ok);
			expect(stdout).toContain("     https://captured.example.test");
		},
	);
});

it("--wait --warmed waits for the warm paths", async () => {
	const replaceAndWarm = async (): Promise<RestartReply> => {
		nextPid += 1;
		const pid = nextPid;
		setImmediate(async () => {
			await patch({ restarting: ["api"] });
			await patch({
				apps: [{ name: "api", pid, status: "ready", warm: ["/login", "/app"] }],
			});
			const now = new Date().toISOString();
			await patch({
				milestones: [
					{ app: "api", pid, text: "warmed /login in 1.1s", at: now },
					{ app: "api", pid, text: "warmed /app in 0.8s", at: now },
				],
			});
		});
		return { status: "began" };
	};

	await withRun(replaceAndWarm, async () => {
		const document = await restartJson(["api"], { wait: 10, warmed: true });
		expect(document.exitCode).toBe(RESTART_EXIT.ok);
		const wait = document.results[0]?.wait;
		expect(wait).toMatchObject({ app: "ready", warmed: "warmed" });
		expect(wait?.steps?.map(({ step }) => step)).toContain("warmed");
	});
});
