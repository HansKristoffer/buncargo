import { beforeEach, describe, expect, it } from "bun:test";
import { buildRunEntry, patchRun, publishRun } from "./run-registry";
import {
	type RegistryWatchDeps,
	watchCheckoutRuns,
	watchRegistryFiles,
} from "./run-registry-watch";
import { useTempDirs, useTempHome } from "./test-env.testing";

/** A clock that only moves when told, timers on it, and scripted watchers. */
function fakeDeps(unwatchable: readonly string[] = []) {
	let now = 1_000;
	const timers: { at: number; fire: () => void }[] = [];
	const listeners = new Map<string, (filename: string | undefined) => void>();
	const deps: RegistryWatchDeps = {
		now: () => now,
		setTimer: (fire, ms) => {
			const timer = { at: now + ms, fire };
			timers.push(timer);
			return () => timers.splice(timers.indexOf(timer), 1);
		},
		watchDir: (dir, onEvent) => {
			if (unwatchable.includes(dir)) throw new Error("ENOSYS");
			listeners.set(dir, onEvent);
			return { close: () => listeners.delete(dir) };
		},
	};
	return {
		deps,
		event: (dir: string, filename: string | undefined) =>
			listeners.get(dir)?.(filename),
		advance(ms: number) {
			now += ms;
			for (const timer of timers.filter((entry) => entry.at <= now)) {
				timers.splice(timers.indexOf(timer), 1);
				timer.fire();
			}
		},
		watching: () => [...listeners.keys()],
	};
}

const RUNS = { dir: "/state", name: "runs.json" };
const REPORT = { dir: "/logs", name: "detached-report-7.json" };

describe("watchRegistryFiles", () => {
	it("wakes on a watched file's change, not on its neighbours'", async () => {
		const fake = fakeDeps();
		const waker = watchRegistryFiles(
			[RUNS, REPORT],
			{ fallbackMs: 2_000 },
			fake.deps,
		);
		expect(fake.watching()).toEqual(["/state", "/logs"]);

		let woke: string | undefined;
		const next = waker.next().then((wake) => {
			woke = wake;
		});
		fake.event("/state", "runs.json.tmp-1-abc");
		fake.event("/logs", "detached-report-8.json");
		await Promise.resolve();
		expect(woke).toBeUndefined();

		fake.event("/logs", "detached-report-7.json");
		await next;
		expect(woke).toBe("changed");
		waker.close();
		expect(fake.watching()).toEqual([]);
	});

	it("keeps a change that landed while nobody waited", async () => {
		const fake = fakeDeps();
		const waker = watchRegistryFiles([RUNS], { fallbackMs: 2_000 }, fake.deps);
		fake.event("/state", "runs.json");
		expect(await waker.next()).toBe("changed");
		// Taken once: the next call waits again.
		const next = waker.next();
		fake.advance(2_000);
		expect(await next).toBe("fallback");
	});

	it("treats an event without a filename as a change", async () => {
		const fake = fakeDeps();
		const waker = watchRegistryFiles([RUNS], { fallbackMs: 2_000 }, fake.deps);
		const next = waker.next();
		fake.event("/state", undefined);
		expect(await next).toBe("changed");
	});

	it("ticks on the fallback, counted from the last tick, and stops at the deadline", async () => {
		const fake = fakeDeps();
		const waker = watchRegistryFiles([RUNS], { fallbackMs: 2_000 }, fake.deps);

		const early = waker.next(1_000 + 500);
		fake.advance(500);
		expect(await early).toBe("deadline");

		// Changes do not push the fallback back: a run SIGKILLed while
		// others keep writing is still noticed on time.
		const changed = waker.next();
		fake.event("/state", "runs.json");
		expect(await changed).toBe("changed");
		const tick = waker.next();
		fake.advance(1_500);
		expect(await tick).toBe("fallback");
	});

	it("refreshes liveness even when a write arrives during every read", async () => {
		const fake = fakeDeps();
		const waker = watchRegistryFiles([RUNS], { fallbackMs: 2_000 }, fake.deps);
		fake.event("/state", "runs.json");
		fake.advance(2_000);
		expect(await waker.next()).toBe("fallback");

		// That read also covers the queued change.
		const next = waker.next();
		fake.advance(2_000);
		expect(await next).toBe("fallback");
		waker.close();
	});

	it("still ticks on a filesystem it cannot watch", async () => {
		const fake = fakeDeps(["/state"]);
		const waker = watchRegistryFiles([RUNS], { fallbackMs: 2_000 }, fake.deps);
		const next = waker.next();
		fake.advance(2_000);
		expect(await next).toBe("fallback");
	});

	it("wakes on wake(), as for a child that exited or a signal", async () => {
		const fake = fakeDeps();
		const waker = watchRegistryFiles([RUNS], { fallbackMs: 2_000 }, fake.deps);
		const next = waker.next();
		waker.wake();
		expect(await next).toBe("changed");
	});
});

describe("watchCheckoutRuns", () => {
	useTempHome();
	const tempDir = useTempDirs();
	let root: string;
	beforeEach(() => {
		root = tempDir("buncargo-watch-root-");
	});

	async function publish(pid: number) {
		await publishRun({
			...buildRunEntry({
				sessionId: "watch-session",
				projectPrefix: "shop",
				projectName: "shop",
				root,
				isWorktree: false,
				processIdentity: undefined,
			}),
			pid,
			apps: [
				{
					name: "api",
					port: 5173,
					url: "http://localhost:5173",
					loopbackUrl: "http://localhost:5173",
					status: "starting",
					pid,
				},
			],
		});
	}

	// What makes `wait` cheap: a rewrite that only moved an app's status
	// is read without asking `ps` again, so a run that died since stays
	// listed until the fallback tick re-checks it.
	it("asks liveness again only after a fallback tick or a new process", async () => {
		const child = Bun.spawn([
			process.execPath,
			"-e",
			"setInterval(() => {}, 1e5)",
		]);
		await publish(child.pid);
		const fake = fakeDeps();
		const runs = watchCheckoutRuns(root, { fallbackMs: 2_000 }, fake.deps);
		try {
			expect((await runs.read()).map((run) => run.pid)).toEqual([child.pid]);

			child.kill();
			await child.exited;
			await patchRun("watch-session", {
				apps: [{ name: "api", status: "ready" }],
			});
			const [cached] = await runs.read();
			expect(cached?.apps[0]?.status).toBe("ready");

			const tick = runs.next();
			fake.advance(2_000);
			expect(await tick).toBe("fallback");
			expect(await runs.read()).toEqual([]);

			// A new process in the entry is checked on the change itself.
			await publish(process.pid);
			expect((await runs.read()).map((run) => run.pid)).toEqual([process.pid]);
		} finally {
			runs.close();
		}
	});

	// The latency `wait --step` used to pay: up to 500 ms of poll interval
	// (250 ms on average) plus a `ps`. A rewrite now wakes the reader as soon
	// as the OS reports it, with a fallback far longer than the test.
	it("wakes as soon as the run rewrites runs.json", async () => {
		await publish(process.pid);
		const runs = watchCheckoutRuns(root, { fallbackMs: 60_000 });
		try {
			await runs.read();
			const next = runs.next();
			const writtenAt = performance.now();
			await patchRun("watch-session", {
				milestones: [
					{
						app: "api",
						pid: process.pid,
						text: "functions reloaded",
						at: new Date().toISOString(),
					},
				],
			});
			expect(await next).toBe("changed");
			const latencyMs = performance.now() - writtenAt;
			const [run] = await runs.read();
			expect(run?.apps[0]?.milestones?.[0]?.text).toBe("functions reloaded");
			expect(latencyMs).toBeLessThan(500);
		} finally {
			runs.close();
		}
	});
});
