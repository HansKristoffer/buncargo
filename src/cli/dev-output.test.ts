import { expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveApps } from "../config/resolve";
import { RunOutput, type StartReply } from "../core/process/run-output";
import * as prompt from "../core/prompt";
import { openDevOutput, restartReply } from "./dev-output";
import { RunTui } from "./tui/run-tui";

// An app's last screen reaches the feed only once `close()` has flushed it:
// the TUI unsubscribed first and lost it, where stream mode printed it.
const none = { leftOut: new Set<string>(), reseed: () => undefined };
const notQueued = () => {
	throw new Error("queued a request the run could act on");
};

it("closes the output before the TUI lets go of it", async () => {
	const root = mkdtempSync(join(tmpdir(), "buncargo-dev-output-"));
	const order: string[] = [];
	const interactive = spyOn(prompt, "isInteractive").mockReturnValue(true);
	// Not drawn: this test's terminal is not the TUI's to take.
	const start = spyOn(RunTui.prototype, "start").mockImplementation(() => {});
	const stop = spyOn(RunTui.prototype, "stop").mockImplementation(() => {
		order.push("tui stopped");
	});
	const close = spyOn(RunOutput.prototype, "close").mockImplementation(
		async () => {
			order.push("output closed");
		},
	);
	try {
		const view = await openDevOutput(
			{
				root,
				sessionId: "dev-output-test",
				urls: {},
				loopbackUrls: {},
				publicUrls: {},
			},
			resolveApps({ api: { port: 3000, devCommand: "bun run api" } }),
			{ tui: "on" },
		);
		expect(view.output.terminals).toBe("pty");
		view.start();
		await view.stop();
		expect(order).toEqual(["output closed", "tui stopped"]);
	} finally {
		interactive.mockRestore();
		start.mockRestore();
		stop.mockRestore();
		close.mockRestore();
		rmSync(root, { recursive: true, force: true });
	}
});

// `buncargo restart` exited 0 whatever became of the request: a reused app
// the run could not replace, or a replacement that failed, read as success.
it("answers a restart request with what the supervisor made of it", async () => {
	const output = new RunOutput({ terminals: "pipe" });
	output.state("api", { state: "ready" });
	const outcomes: (() => Promise<boolean>)[] = [
		async () => true,
		async () => false,
		async () => {
			throw new Error("port 3000 is taken");
		},
	];
	output.controls = {
		restart: () => (outcomes.shift() ?? (async () => true))(),
		stop: async () => false,
	};
	expect(await restartReply(output, "api", none, notQueued)).toEqual({
		status: "began",
	});
	expect(await restartReply(output, "api", none, notQueued)).toMatchObject({
		status: "not-ours",
	});
	expect(await restartReply(output, "api", none, notQueued)).toEqual({
		status: "failed",
		reason: "port 3000 is taken",
	});
	expect(await restartReply(output, "web", none, notQueued)).toMatchObject({
		status: "not-ours",
	});
});

// A restart that stops a running seed reruns it: known only once the
// restart took the app down, so the answer asks after it.
it("says the seed reruns when the restart stopped a running one", async () => {
	const output = new RunOutput({ terminals: "pipe" });
	output.state("admin", { state: "ready" });
	let stoppedSeed = false;
	output.controls = {
		restart: async () => {
			stoppedSeed = true;
			return true;
		},
		stop: async () => false,
	};
	const run = {
		leftOut: new Set<string>(),
		reseed: () => (stoppedSeed ? "pnpm -s seed" : undefined),
	};
	expect(await restartReply(output, "admin", run, notQueued)).toEqual({
		status: "began",
		reseed: "pnpm -s seed",
	});
});

it("answers a restart request for an app the run left out by starting it", async () => {
	const output = new RunOutput({ terminals: "pipe" });
	output.controls = {
		restart: async () => true,
		stop: async () => false,
	};
	const leftOut = { leftOut: new Set(["mobile"]), reseed: () => undefined };

	const replies: (() => Promise<StartReply>)[] = [
		async () => ({ status: "started", apps: ["metro", "mobile"] }),
		async () => ({ status: "refused", reason: "mobile needs redis" }),
		async () => {
			throw new Error("Required secrets are missing");
		},
	];
	output.startApp = async () => {
		const next = replies.shift();
		if (!next) throw new Error("asked more often than answered");
		return next();
	};

	expect(await restartReply(output, "mobile", leftOut, notQueued)).toEqual({
		status: "started",
		apps: ["metro", "mobile"],
	});
	expect(await restartReply(output, "mobile", leftOut, notQueued)).toEqual({
		status: "refused",
		reason: "mobile needs redis",
	});
	expect(await restartReply(output, "mobile", leftOut, notQueued)).toEqual({
		status: "failed",
		reason: "Required secrets are missing",
	});
	// Taken on and still coming up: asking again does not restart it.
	output.state("mobile", { state: "starting" });
	expect(await restartReply(output, "mobile", leftOut, notQueued)).toEqual({
		status: "started",
		apps: [],
	});

	// Not one it left out: as before.
	expect(await restartReply(output, "web", leftOut, notQueued)).toMatchObject({
		status: "not-ours",
	});
});

// Asked right after `dev --detach` returned, while the seed still ran: it
// refused ("ask again once they are up") though `status` read every app ready.
it("queues a start asked for during startup until the run binds it", async () => {
	const output = new RunOutput({ terminals: "pipe" });
	output.controls = { restart: async () => true, stop: async () => false };
	const run = { leftOut: new Set(["frontend"]), reseed: () => undefined };
	const queued = Promise.withResolvers<void>();

	const reply = restartReply(output, "frontend", run, queued.resolve);
	// Said queued before anything is bound, so the command keeps waiting.
	await queued.promise;

	output.startApp = async (name) => ({ status: "started", apps: [name] });
	expect(await reply).toEqual({ status: "started", apps: ["frontend"] });
});

it("answers a queued start once the run ends before binding it", async () => {
	const output = new RunOutput({ terminals: "pipe" });
	output.controls = { restart: async () => true, stop: async () => false };
	const run = { leftOut: new Set(["frontend"]), reseed: () => undefined };

	const reply = restartReply(output, "frontend", run, () => {});
	await output.close();
	expect(await reply).toMatchObject({
		status: "failed",
		reason: expect.stringContaining("run ended before its startup finished"),
	});
});

it("says the seed reruns after a restart of an app it reseeds", async () => {
	const output = new RunOutput({ terminals: "pipe" });
	output.state("firebase", { state: "ready" });
	output.state("admin", { state: "ready" });
	output.controls = { restart: async () => true, stop: async () => false };
	const run = {
		leftOut: new Set<string>(),
		reseed: (app: string) => (app === "firebase" ? "pnpm -s seed" : undefined),
	};

	expect(await restartReply(output, "firebase", run, notQueued)).toEqual({
		status: "began",
		reseed: "pnpm -s seed",
	});
	// In `seed.afterApps` but keeping its data: nothing more to say.
	expect(await restartReply(output, "admin", run, notQueued)).toEqual({
		status: "began",
	});
});

it("keeps left-out apps above tasks, wires their actions, and graduates them from pendingLeftOut", async () => {
	const root = mkdtempSync(join(tmpdir(), "buncargo-dev-output-"));
	const interactive = spyOn(prompt, "isInteractive").mockReturnValue(true);
	let capturedTuiOptions:
		| {
				apps: readonly string[];
				actions?: readonly {
					app: string;
					key: string;
					label: string;
					open: string;
				}[];
		  }
		| undefined;
	const start = spyOn(RunTui.prototype, "start").mockImplementation(function (
		this: RunTui,
	) {
		capturedTuiOptions = (
			this as unknown as { options: typeof capturedTuiOptions }
		).options;
	});
	const stop = spyOn(RunTui.prototype, "stop").mockImplementation(() => {});
	const allApps = resolveApps({
		api: { port: 3000, devCommand: "bun run api" },
		shop: {
			port: 3001,
			devCommand: "bun run shop",
			actions: [{ key: "p", label: "Preview", open: "previewUrl" }],
		},
	});
	try {
		const view = await openDevOutput(
			{
				root,
				sessionId: "dev-output-late-test",
				urls: {},
				loopbackUrls: {},
				publicUrls: {},
			},
			{ api: allApps.api },
			{
				tui: "on",
				leftOut: ["shop"],
				tasks: ["codegen"],
				allApps,
			},
		);
		view.start();
		expect(capturedTuiOptions?.apps).toEqual(["api", "shop", "codegen"]);
		expect(capturedTuiOptions?.actions).toEqual([
			{ app: "shop", key: "p", label: "Preview", open: "previewUrl" },
		]);

		const startRestartCalls: string[] = [];
		view.output.controls = {
			restart: async (name) => {
				startRestartCalls.push(name);
				return true;
			},
			stop: async () => false,
		};
		// While starting for the first time, it is still pending left-out; once
		// it reaches `ready`, it graduates so later restarts during `starting`
		// route to `controls.restart` instead of "already starting".
		const { requestRestart, awaitRestartReply } =
			await import("./restart-requests");
		const answer = {
			answerMs: 5_000,
			queuedUntil: Number.POSITIVE_INFINITY,
			runAlive: async () => true,
			onQueued: () => {},
		};
		view.output.state("shop", { state: "starting" });
		const firstId = requestRestart(root, "dev-output-late-test", "shop");
		expect(
			(await awaitRestartReply(root, "dev-output-late-test", firstId, answer))
				.reply,
		).toEqual({ status: "started", apps: [] });

		view.output.state("shop", { state: "ready" });
		view.output.state("shop", { state: "starting" });
		const secondId = requestRestart(root, "dev-output-late-test", "shop");
		expect(
			(await awaitRestartReply(root, "dev-output-late-test", secondId, answer))
				.reply,
		).toEqual({ status: "began" });
		expect(startRestartCalls).toEqual(["shop"]);

		await view.stop();
	} finally {
		interactive.mockRestore();
		start.mockRestore();
		stop.mockRestore();
		rmSync(root, { recursive: true, force: true });
	}
});
