import { describe, expect, it } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { resolveApps } from "../config/resolve";
import { AppLogs } from "../core/process/app-logs";
import { RunOutput } from "../core/process/run-output";
import {
	findRunsByRoot,
	patchRun,
	publishRun,
	type RunEntry,
	retireRuns,
} from "../core/run-registry";
import { ownRunEntry } from "../core/run-registry.testing";
import { until, useTempDirs } from "../core/test-env.testing";
import {
	attachedAppState,
	attachedRunNotice,
	attachToExistingRun,
	planAttachedPanes,
	runTookOnSeed,
	selectAttachableRun,
	startRunLogTail,
} from "./dev-attach";
import { watchRestartRequests } from "./restart-requests";
import { layoutSidebar } from "./tui/render";

const tempDir = useTempDirs();

function stubRun(
	overrides: Partial<RunEntry> & { sessionId: string },
): RunEntry {
	return {
		...ownRunEntry({
			sessionId: overrides.sessionId,
			projectPrefix: "app",
			projectName: "app-dev",
			root: "/repo",
		}),
		...overrides,
	};
}

function appRow(
	name: string,
	port: number,
	extra: Partial<RunEntry["apps"][number]> = {},
): RunEntry["apps"][number] {
	return {
		name,
		port,
		url: `http://localhost:${port}`,
		loopbackUrl: `http://localhost:${port}`,
		status: "ready",
		...extra,
	};
}

describe("selectAttachableRun", () => {
	const own = { sessionId: "self", projectName: "app-dev" };

	it("takes only a run of this stack that serves every app itself", () => {
		const reusedOnly = stubRun({
			sessionId: "reused-only",
			apps: [appRow("api", 3000, { status: "reused" })],
		});
		const partial = stubRun({
			sessionId: "partial",
			apps: [appRow("api", 3000, { pid: 101 })],
		});
		const full = stubRun({
			sessionId: "full",
			apps: [
				appRow("api", 3000, { pid: 201 }),
				appRow("web", 5173, { pid: 202 }),
			],
		});
		const otherStack = stubRun({
			sessionId: "suffixed",
			projectName: "app-dev-ci",
			startedAt: "2026-12-31T00:00:00.000Z",
			apps: [
				appRow("api", 3100, { pid: 301 }),
				appRow("web", 5273, { pid: 302 }),
			],
		});

		const runs = [reusedOnly, partial, full, otherStack];
		expect(selectAttachableRun(runs, ["api", "web"], own)?.sessionId).toBe(
			"full",
		);
		// `web` held by something no run started: nothing to attach to.
		expect(
			selectAttachableRun([reusedOnly, partial], ["api", "web"], own),
		).toBeUndefined();
		expect(
			selectAttachableRun([full], ["api"], { ...own, sessionId: "full" }),
		).toBeUndefined();
	});

	it("takes the newest of several", () => {
		const older = stubRun({
			sessionId: "older",
			startedAt: "2026-12-01T09:00:00.000Z",
			apps: [appRow("api", 3000, { pid: 101 })],
		});
		const newer = stubRun({
			sessionId: "newer",
			startedAt: "2026-12-01T10:00:00.000Z",
			apps: [appRow("api", 3000, { pid: 102 })],
		});
		expect(selectAttachableRun([newer, older], ["api"], own)?.sessionId).toBe(
			"newer",
		);
	});
});

describe("runTookOnSeed", () => {
	const seed = (status: NonNullable<RunEntry["seed"]>["status"]) => ({
		status,
		command: "bun run seed",
		startedAt: "2026-12-01T10:00:00.000Z",
	});
	const serving = stubRun({
		sessionId: "serving",
		apps: [
			appRow("firebase", 9099, { pid: 101 }),
			appRow("admin", 3000, { pid: 102 }),
		],
	});

	it("takes a run that serves every seed app and ran, runs or will run the seed", () => {
		const apps = ["firebase", "admin"];
		expect(runTookOnSeed({ ...serving, seedPlanned: true }, apps)).toBe(true);
		for (const status of ["running", "succeeded", "not-needed"] as const) {
			expect(runTookOnSeed({ ...serving, seed: seed(status) }, apps)).toBe(
				true,
			);
		}
	});

	it("leaves the seed to this run when that run failed it, never seeded, or lacks a seed app", () => {
		expect(
			runTookOnSeed({ ...serving, seed: seed("failed") }, ["firebase"]),
		).toBe(false);
		// A library `start()` that skipped it, or a buncargo that never wrote it.
		expect(runTookOnSeed(serving, ["firebase"])).toBe(false);
		expect(
			runTookOnSeed({ ...serving, seedPlanned: true }, ["firebase", "web"]),
		).toBe(false);
		const reusing = {
			...serving,
			seedPlanned: true,
			apps: [appRow("firebase", 9099, { status: "reused" })],
		};
		expect(runTookOnSeed(reusing, ["firebase"])).toBe(false);
	});
});

describe("attachedAppState, attachedRunNotice & planAttachedPanes", () => {
	it("maps every RunAppStatus into sidebar state details", () => {
		expect(attachedAppState({ status: "ready" })).toEqual({ state: "ready" });
		expect(attachedAppState({ status: "reused" })).toEqual({
			state: "ready",
			detail: "reused",
		});
		expect(attachedAppState({ status: "starting" })).toEqual({
			state: "starting",
		});
		expect(attachedAppState({ status: "stopped" })).toEqual({
			state: "stopped",
			detail: "stopped",
			restartable: true,
		});
		expect(attachedAppState({ status: "failed", exit: "exit 1" })).toEqual({
			state: "failed",
			detail: "exit 1",
			restartable: true,
		});
	});

	it("builds notices whose lines fit the narrowest sidebar whole", () => {
		const shown = (notice: ReturnType<typeof attachedRunNotice>) =>
			layoutSidebar([], 0, 24, 14, 0, notice)
				.rows.map((row) => Bun.stripANSI(row))
				.join("\n");

		const terminal = attachedRunNotice({ pid: 1234567, detached: false }, true);
		expect(terminal.tone).toBe("connected");
		expect(terminal.action).toEqual({ key: "t", label: "Restart here" });
		expect(shown(terminal)).toContain("another terminal");
		expect(shown(terminal)).toContain("pid 1234567");

		const detached = attachedRunNotice({ pid: 1234567, detached: true }, true);
		expect(shown(detached)).toContain("the background");

		const ended = attachedRunNotice({ pid: 1234567, detached: false }, false);
		expect(ended.tone).toBe("disconnected");
		expect(ended.action).toEqual({ key: "t", label: "Start here" });
		expect(shown(ended)).toContain("was pid 1234567");
	});

	it("orders active apps, then left-out startable apps", () => {
		const allApps = resolveApps({
			api: { port: 3000, devCommand: "bun run api" },
			web: { port: 5173, devCommand: "bun run web" },
			admin: { port: 5174, devCommand: "bun run admin" },
			external: { port: 8080, devCommand: false },
		});
		const plan = planAttachedPanes({
			allApps,
			run: {
				apps: [
					{
						name: "web",
						port: 5173,
						url: "http://localhost:5173",
						loopbackUrl: "http://localhost:5173",
						status: "ready",
					},
					{
						name: "api",
						port: 3000,
						url: "http://localhost:3000",
						loopbackUrl: "http://localhost:3000",
						status: "ready",
					},
				],
			},
		});
		expect(plan.panes).toEqual(["api", "web", "admin"]);
		expect([...plan.leftOut]).toEqual(["admin"]);
	});
});

describe("startRunLogTail", () => {
	it("loads historical logs chronologically, streams appends, and survives rotation", async () => {
		const root = tempDir("buncargo-attach-logs-");
		const sessionId = "attach-session-1234";
		const logs = new AppLogs(root, sessionId);
		logs.write("api", "api first", new Date("2026-12-11T09:00:01.000Z"));
		logs.write("web", "web second", new Date("2026-12-11T09:00:02.000Z"));
		logs.write("api", "[buncargo] ready", new Date("2026-12-11T09:00:03.000Z"));
		logs.flush();

		const output = new RunOutput({ terminals: "pipe", tailLines: 500 });
		const seen: Array<{ app: string; text: string; event: boolean }> = [];
		output.subscribe({
			line: (line) =>
				seen.push({ app: line.app, text: line.text, event: line.event }),
		});

		const tail = startRunLogTail(root, sessionId, output);
		try {
			expect(tail.dir()).toBe(logs.dir);
			expect(seen).toEqual([
				{ app: "api", text: "api first", event: false },
				{ app: "web", text: "web second", event: false },
				{ app: "api", text: "ready", event: true },
			]);

			// Appended lines stream live into RunOutput.
			appendFileSync(logs.file("api"), "2026-12-11T09:00:04.000Z api live\n");
			await until(() => seen.some((l) => l.text === "api live"));

			// Truncated/rotated log file resets offset and streams new lines.
			writeFileSync(logs.file("api"), "2026-12-11T09:00:05.000Z rotated\n");
			await until(() => seen.some((l) => l.text === "rotated"));
		} finally {
			tail.stop();
		}
	});
});

/** A terminal that records what was drawn, and takes keys through `stdin`. */
function fakeTerminal() {
	const writes: string[] = [];
	const stdin = Object.assign(new PassThrough(), {
		setRawMode: () => stdin,
	});
	const stdout = Object.assign(new PassThrough(), {
		columns: 140,
		rows: 24,
		write(chunk: string | Uint8Array) {
			writes.push(String(chunk));
			return true;
		},
	});
	return {
		stdin: stdin as unknown as NodeJS.ReadStream,
		stdout: stdout as unknown as NodeJS.WriteStream,
		drawn: () => Bun.stripANSI(writes.join("")),
	};
}

describe("attachToExistingRun", () => {
	it("shows the run's history, follows its rows, forwards r, refuses to stop a reused app, follows the run ending, and takes over on t", async () => {
		const root = tempDir("buncargo-attach-view-");
		const run = stubRun({
			sessionId: "attach-view-session",
			root,
			apps: [
				appRow("api", 3000, { pid: process.pid }),
				appRow("web", 5173, { status: "reused" }),
			],
			captures: { previewUrl: "https://preview.example" },
		});
		const logs = new AppLogs(root, run.sessionId);
		logs.write("api", "api history line", new Date("2026-12-11T09:00:01Z"));
		logs.flush();
		await publishRun(run);

		const terminal = fakeTerminal();
		const controller = new AbortController();
		let runEnded = 0;
		try {
			const outcome = attachToExistingRun({
				env: {
					root,
					projectName: run.projectName,
					portOffset: 0,
					ports: { api: 3000, web: 5173 },
					urls: {},
					loopbackUrls: {},
					publicUrls: {},
					hosts: null,
					apps: resolveApps({
						api: {
							port: 3000,
							devCommand: "bun run api",
							captures: { previewUrl: { pattern: /preview/, as: "value" } },
							actions: [{ key: "p", label: "preview", open: "previewUrl" }],
						},
						web: { port: 5173, devCommand: "bun run web" },
					}),
				},
				run,
				serviceKeys: [],
				links: () => [],
				warnings: [],
				onRunEnded: async () => {
					runEnded++;
				},
				signal: controller.signal,
				terminal,
			});

			// The Overview, the first screen, holds what the run said before.
			await until(() => terminal.drawn().includes("api history line"));
			expect(terminal.drawn()).toContain("Connected");
			expect(terminal.drawn()).toContain("Restart here");
			// The run's captured values back the apps' actions here too.
			expect(terminal.drawn()).toContain("p preview");

			// The sidebar follows the run's rows as they change.
			await patchRun(run.sessionId, {
				apps: [{ name: "api", status: "failed", exit: "exit 7" }],
			});
			await until(() => terminal.drawn().includes("exit 7"));

			// `r` asks the run itself to restart the app.
			const restarted: string[] = [];
			const stopAnswering = watchRestartRequests(
				root,
				run.sessionId,
				async (app) => {
					restarted.push(app);
					return { status: "began" };
				},
				() => true,
			);
			try {
				terminal.stdin.write("j");
				terminal.stdin.write("r");
				await until(() => restarted.length > 0);
				expect(restarted).toEqual(["api"]);
			} finally {
				stopAnswering();
			}

			// Overview, api, web: the reused one is nobody's to stop.
			terminal.stdin.write("j");
			terminal.stdin.write("s");
			await until(() => terminal.drawn().includes("Could not stop web"));

			await retireRuns(await findRunsByRoot(root));
			await until(() => terminal.drawn().includes("Disconnected"));
			// This run holds the containers the moment the watched run is gone.
			await until(() => runEnded === 1);

			terminal.stdin.write("t");
			expect(await outcome).toBe("takeover");
		} finally {
			controller.abort();
			await retireRuns(await findRunsByRoot(root));
		}
	});

	it("ends as quit when the run is interrupted", async () => {
		const root = tempDir("buncargo-attach-quit-");
		const run = stubRun({
			sessionId: "attach-quit-session",
			root,
			apps: [appRow("api", 3000, { pid: process.pid })],
		});
		const controller = new AbortController();
		const outcome = attachToExistingRun({
			env: {
				root,
				projectName: run.projectName,
				portOffset: 0,
				ports: { api: 3000 },
				urls: {},
				loopbackUrls: {},
				publicUrls: {},
				hosts: null,
				apps: resolveApps({ api: { port: 3000, devCommand: "bun run api" } }),
			},
			run,
			serviceKeys: [],
			links: () => [],
			warnings: [],
			onRunEnded: async () => {},
			signal: controller.signal,
			terminal: fakeTerminal(),
		});
		controller.abort();
		expect(await outcome).toBe("quit");
	});
});
