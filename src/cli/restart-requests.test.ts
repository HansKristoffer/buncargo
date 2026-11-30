import { expect, it } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

const began = (): Promise<RestartReply> => Promise.resolve({ status: "began" });

it("restarts each requested app once, answering every request, including one asked for while draining", async () => {
	const root = mkdtempSync(join(tmpdir(), "buncargo-restart-requests-"));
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
		rmSync(root, { recursive: true, force: true });
	}
});

// Asked before the run's apps had spawned: reading and dropping it would leave
// `restart` having said it was asked.
it("keeps a restart request until the run can act on it", async () => {
	const root = mkdtempSync(join(tmpdir(), "buncargo-restart-pending-"));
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
		const deadline = performance.now() + 5_000;
		while (polls < 2 && performance.now() < deadline) await Bun.sleep(20);
		expect(restarted).toEqual([]);
		ready = true;
		while (restarted.length === 0 && performance.now() < deadline) {
			await Bun.sleep(20);
		}
		expect(restarted).toEqual(["api"]);
	} finally {
		stop();
		rmSync(root, { recursive: true, force: true });
	}
});

// The command gave up after 10 s on a run that was still seeding, and said
// the run did not answer: a queued request waits for as long as the run lives.
it("keeps waiting on a request the run queued behind its startup", async () => {
	const root = mkdtempSync(join(tmpdir(), "buncargo-restart-queued-"));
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
		rmSync(root, { recursive: true, force: true });
	}
});

it("stops waiting on a queued request once the run is gone, or the timeout passed", async () => {
	const root = mkdtempSync(join(tmpdir(), "buncargo-restart-ended-"));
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
		rmSync(root, { recursive: true, force: true });
	}
});

it("delivers sent keys in order, every one of them, and apart from restarts", async () => {
	const root = mkdtempSync(join(tmpdir(), "buncargo-send-requests-"));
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
		for (let i = 0; i < 40 && sent.length < 3; i++) await Bun.sleep(50);
		expect(sent).toEqual(['expo:"r"', 'expo:"r"', 'expo:"i\\r"']);
		expect(restarted).toEqual([]);
	} finally {
		stopSends();
		stopRestarts();
		rmSync(root, { recursive: true, force: true });
	}
});

it("answers each send with whether the app took the keys", async () => {
	const root = mkdtempSync(join(tmpdir(), "buncargo-send-replies-"));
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
	rmSync(root, { recursive: true, force: true });
});

// It polled every 4–50 ms; it now wakes when the run renames the file away.
it("says a restart request was taken once the run takes it, and not before", async () => {
	const root = mkdtempSync(join(tmpdir(), "buncargo-restart-taken-"));
	try {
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
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// Watching for the answer made the replies directory, which nothing removed
// when no run answered.
it("leaves no replies directory behind when no run answers", async () => {
	const root = mkdtempSync(join(tmpdir(), "buncargo-send-unanswered-"));
	try {
		const id = requestSend(root, "s1", "web", "r");
		expect(await awaitSendReply(root, "s1", id, 20)).toBeUndefined();
		expect(readdirSync(join(root, ".buncargo", "send"))).toEqual(["s1"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
