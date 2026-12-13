import { expect, it } from "bun:test";
import {
	closeSync,
	existsSync,
	openSync,
	readdirSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { withFileLock } from "../core/file-lock";
import { getProjectStateDir } from "../core/state-paths";
import { until, useTempDirs } from "../core/test-env.testing";
import {
	awaitRestartReply,
	awaitRestartTaken,
	awaitSendReply,
	type RestartReply,
	requestRestart,
	requestSend,
	watchRestartRequests,
	watchSendRequests,
} from "./restart-requests";

const tempDir = useTempDirs();

const began = (): Promise<RestartReply> => Promise.resolve({ status: "began" });

it("keeps a request file until the writer finishes its append", async () => {
	const root = tempDir("buncargo-restart-append-");
	const dir = join(getProjectStateDir(root), "restart");
	const file = join(dir, "s1");
	const draining = Promise.withResolvers<void>();
	const restarted: string[] = [];
	const stop = watchRestartRequests(
		root,
		"s1",
		(app) => {
			restarted.push(app);
			return began();
		},
		() => {
			draining.resolve();
			return true;
		},
	);
	try {
		// Creating the file wakes the run before appendFileSync writes the line.
		await withFileLock(dir, async () => {
			const fd = openSync(file, "a");
			try {
				await draining.promise;
				expect(existsSync(file)).toBe(true);
				writeSync(fd, '{"id":"one","app":"admin"}\n');
			} finally {
				closeSync(fd);
			}
		});
		await until(() => restarted.length > 0, { what: "the completed request" });
		expect(restarted).toEqual(["admin"]);
	} finally {
		stop();
	}
});

it("restarts each requested app once, answering every request, including one asked for while draining", async () => {
	const root = tempDir("buncargo-restart-requests-");
	const restarted: string[] = [];
	let drained: string | undefined;
	const stop = watchRestartRequests(
		root,
		"s1",
		(app) => {
			restarted.push(app);
			// Asked again while the previous batch is being handled.
			if (app === "api") drained = requestRestart(root, "s1", "shopify");
			return app === "api"
				? began()
				: Promise.resolve({ status: "failed", reason: "port taken" });
		},
		() => true,
	);
	try {
		const first = requestRestart(root, "s1", "api");
		const second = requestRestart(root, "s1", "api");
		const answer = {
			answerMs: 5_000,
			queuedUntil: Number.POSITIVE_INFINITY,
			runAlive: async () => true,
			onQueued: () => {},
		};
		expect(await awaitRestartReply(root, "s1", first, answer)).toEqual({
			reply: { status: "began" },
			queued: false,
			ended: "answered",
		});
		expect((await awaitRestartReply(root, "s1", second, answer)).reply).toEqual(
			{ status: "began" },
		);
		if (drained === undefined) throw new Error("shopify was not requested");
		expect(
			(await awaitRestartReply(root, "s1", drained, answer)).reply,
		).toEqual({ status: "failed", reason: "port taken" });
		expect(restarted).toEqual(["api", "shopify"]);
	} finally {
		stop();
	}
});

// Asked before the run's apps had spawned: reading and dropping it would leave
// `restart` having said it was asked.
it("keeps a restart request until the run can act on it", async () => {
	const root = tempDir("buncargo-restart-pending-");
	const restarted: string[] = [];
	let ready = false;
	let polls = 0;
	const stop = watchRestartRequests(
		root,
		"s1",
		(app) => {
			restarted.push(app);
			return began();
		},
		() => {
			polls++;
			return ready;
		},
	);
	try {
		requestRestart(root, "s1", "api");
		await until(() => polls >= 2, { what: "two readiness polls" });
		expect(restarted).toEqual([]);
		ready = true;
		await until(() => restarted.length > 0, { what: "the restart" });
		expect(restarted).toEqual(["api"]);
	} finally {
		stop();
	}
});

// The command gave up after 10 s on a run that was still seeding, and said
// the run did not answer: a queued request waits for as long as the run lives.
it("keeps waiting on a request the run queued behind its startup", async () => {
	const root = tempDir("buncargo-restart-queued-");
	const marked = Promise.withResolvers<void>();
	const startup = Promise.withResolvers<void>();
	const stop = watchRestartRequests(
		root,
		"s1",
		async (_app, queued) => {
			queued();
			marked.resolve();
			await startup.promise;
			return { status: "started", apps: ["frontend"] };
		},
		() => true,
	);
	try {
		const id = requestRestart(root, "s1", "frontend");
		await marked.promise;
		// No answer time at all: only the queued mark keeps it waiting.
		const answer = await awaitRestartReply(root, "s1", id, {
			answerMs: 0,
			queuedUntil: Number.POSITIVE_INFINITY,
			runAlive: async () => true,
			onQueued: () => startup.resolve(),
		});
		expect(answer).toEqual({
			reply: { status: "started", apps: ["frontend"] },
			queued: true,
			ended: "answered",
		});
	} finally {
		startup.resolve();
		stop();
	}
});

it("stops waiting on a queued request once the run is gone, or the timeout passed", async () => {
	const root = tempDir("buncargo-restart-ended-");
	let marked = Promise.withResolvers<void>();
	const stop = watchRestartRequests(
		root,
		"s1",
		(_app, queued) => {
			queued();
			marked.resolve();
			return new Promise<RestartReply>(() => {});
		},
		() => true,
	);
	try {
		const id = requestRestart(root, "s1", "frontend");
		await marked.promise;
		marked = Promise.withResolvers<void>();
		const gone = {
			answerMs: 0,
			queuedUntil: Number.POSITIVE_INFINITY,
			runAlive: async () => false,
			onQueued: () => {},
		};
		expect(await awaitRestartReply(root, "s1", id, gone)).toEqual({
			reply: undefined,
			queued: true,
			ended: "run-ended",
		});
		// `restart --wait --timeout`: the timeout bounds the queued wait too.
		const second = requestRestart(root, "s1", "frontend");
		await marked.promise;
		const bounded = { ...gone, queuedUntil: 0, runAlive: async () => true };
		expect(await awaitRestartReply(root, "s1", second, bounded)).toEqual({
			reply: undefined,
			queued: true,
			ended: "timed-out",
		});
	} finally {
		stop();
	}
});

it("delivers sent keys in order, every one of them, and apart from restarts", async () => {
	const root = tempDir("buncargo-send-requests-");
	const sent: string[] = [];
	const restarted: string[] = [];
	const stopSends = watchSendRequests(root, "s1", (app, text) => {
		sent.push(`${app}:${JSON.stringify(text)}`);
		return undefined;
	});
	const stopRestarts = watchRestartRequests(
		root,
		"s1",
		(app) => {
			restarted.push(app);
			return began();
		},
		() => true,
	);
	try {
		requestSend(root, "s1", "expo", "r");
		requestSend(root, "s1", "expo", "r");
		requestSend(root, "s1", "expo", "i\r");
		await until(() => sent.length >= 3, { what: "three sends" });
		expect(sent).toEqual(['expo:"r"', 'expo:"r"', 'expo:"i\\r"']);
		expect(restarted).toEqual([]);
	} finally {
		stopSends();
		stopRestarts();
	}
});

it("answers each send with whether the app took the keys", async () => {
	const root = tempDir("buncargo-send-replies-");
	const stop = watchSendRequests(root, "s1", (app) =>
		app === "expo" ? undefined : "it reads no keys",
	);
	try {
		const typed = requestSend(root, "s1", "expo", "i");
		const refused = requestSend(root, "s1", "api", "i");
		expect(await awaitSendReply(root, "s1", typed, 5_000)).toEqual({
			delivered: true,
		});
		expect(await awaitSendReply(root, "s1", refused, 5_000)).toEqual({
			delivered: false,
			reason: "it reads no keys",
		});
	} finally {
		stop();
	}
	// Nobody is listening any more: no answer, not a hang.
	const unanswered = requestSend(root, "s1", "expo", "i");
	expect(await awaitSendReply(root, "s1", unanswered, 100)).toBeUndefined();
});

// It polled every 4–50 ms; it now wakes when the run renames the file away.
it("says a restart request was taken once the run takes it, and not before", async () => {
	const root = tempDir("buncargo-restart-taken-");
	requestRestart(root, "s1", "api");
	expect(await awaitRestartTaken(root, "s1", 50)).toBe(false);

	let ready = false;
	const stop = watchRestartRequests(root, "s1", began, () => ready);
	try {
		const taken = awaitRestartTaken(root, "s1", 5_000);
		ready = true;
		expect(await taken).toBe(true);
	} finally {
		stop();
	}
});

// A viewer that quits must not sit out the waits: their timers keep the process open.
it("stops waiting for a restart's taking and its answer once the caller aborts", async () => {
	const root = tempDir("buncargo-restart-abort-");
	const id = requestRestart(root, "s1", "api");

	const taken = new AbortController();
	const waitingTaken = awaitRestartTaken(root, "s1", 60_000, taken.signal);
	taken.abort();
	expect(await waitingTaken).toBe(false);

	const answer = new AbortController();
	const waitingAnswer = awaitRestartReply(root, "s1", id, {
		answerMs: 60_000,
		queuedUntil: Number.POSITIVE_INFINITY,
		runAlive: async () => true,
		onQueued: () => {},
		signal: answer.signal,
	});
	answer.abort();
	expect(await waitingAnswer).toEqual({
		reply: undefined,
		queued: false,
		ended: "no-answer",
	});
});

// Watching for the answer made the replies directory, which nothing removed
// when no run answered.
it("leaves no replies directory behind when no run answers", async () => {
	const root = tempDir("buncargo-send-unanswered-");
	const id = requestSend(root, "s1", "web", "r");
	expect(await awaitSendReply(root, "s1", id, 20)).toBeUndefined();
	expect(readdirSync(join(root, ".buncargo", "send"))).toEqual(["s1"]);
});
