import { afterEach, describe, expect, it, jest, spyOn } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as deadline from "./deadline";
import {
	FileLockTimeoutError,
	withFileLock,
	withFileLockSync,
} from "./file-lock";
import { until, useTempDirs } from "./test-env.testing";

const children: ReturnType<typeof Bun.spawn>[] = [];
afterEach(async () => {
	for (const child of children.splice(0)) {
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
	}
});
// Registered after the children's cleanup, so they are gone before their dirs.
const tempDir = useTempDirs();

function tempTarget(): string {
	const dir = tempDir("buncargo-lock-");
	return join(dir, "state.json");
}
function holder(target: string, body: string) {
	const child = Bun.spawn(
		[
			process.execPath,
			"--eval",
			`
		import { withFileLock } from ${JSON.stringify(join(import.meta.dir, "file-lock.ts"))};
		await withFileLock(${JSON.stringify(target)}, async () => { ${body} }, { timeoutMs: 15000 });
	`,
		],
		{ stdout: "pipe", stderr: "pipe" },
	);
	children.push(child);
	return child;
}
const waitForFile = (path: string) =>
	until(() => existsSync(path), { what: `the child marker at ${path}` });

describe("withFileLock", () => {
	it("returns results and keeps the same lock inode across releases", async () => {
		const target = tempTarget();
		expect(await withFileLock(target, async () => "done")).toBe("done");
		const inode = statSync(`${target}.lock.v2`).ino;
		expect(await withFileLock(target, async () => "again")).toBe("again");
		expect(statSync(`${target}.lock.v2`).ino).toBe(inode);
	});

	it("releases ownership when the operation throws", async () => {
		const target = tempTarget();
		await expect(
			withFileLock(target, async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(await withFileLock(target, async () => "recovered")).toBe(
			"recovered",
		);
	});

	it("serializes overlapping holders in the same process", async () => {
		const target = tempTarget();
		let active = 0;
		let maxActive = 0;
		await Promise.all(
			Array.from({ length: 6 }, () =>
				withFileLock(target, async () => {
					active += 1;
					maxActive = Math.max(maxActive, active);
					await Bun.sleep(5);
					active -= 1;
				}),
			),
		);
		expect(maxActive).toBe(1);
	});

	it("skips a cancelled waiter and wakes the next on release without a poll", async () => {
		const target = tempTarget();
		const cancel = new AbortController();
		let waiting = Promise.withResolvers<void>();
		const sleep = deadline.abortableSleep;
		const poll = spyOn(deadline, "abortableSleep").mockImplementation(
			(...args) => {
				waiting.resolve();
				return sleep(...args);
			},
		);
		let next: Promise<void> | undefined;
		const entered: string[] = [];

		jest.useFakeTimers();
		try {
			await withFileLock(target, async () => {
				const first = withFileLock(target, async () => entered.push("first"), {
					signal: cancel.signal,
				});
				await waiting.promise;
				waiting = Promise.withResolvers<void>();
				next = withFileLock(target, async () => {
					entered.push("next");
				});
				await waiting.promise;
				cancel.abort(new Error("cancelled"));
				await expect(first).rejects.toThrow("cancelled");
				expect(jest.getTimerCount()).toBe(1);
			});
			expect(jest.getTimerCount()).toBe(0);
		} finally {
			poll.mockRestore();
			jest.runOnlyPendingTimers();
			jest.useRealTimers();
			await next;
		}
		expect(entered).toEqual(["next"]);
	});

	it("times out without running the operation or stealing a live lock", async () => {
		const target = tempTarget();
		let entered = false;
		await withFileLock(target, async () => {
			await expect(
				withFileLock(
					target,
					async () => {
						entered = true;
					},
					{ timeoutMs: 60 },
				),
			).rejects.toBeInstanceOf(FileLockTimeoutError);
			expect(entered).toBe(false);
		});
		expect(await withFileLock(target, async () => "released")).toBe("released");
	});

	it("never steals a lock from another process that is still alive", async () => {
		const target = tempTarget();
		const marker = `${target}.entered`;
		const child = holder(
			target,
			`await Bun.write(${JSON.stringify(marker)}, "ready"); await Bun.sleep(60000);`,
		);
		await waitForFile(marker);
		let entered = false;
		await expect(
			withFileLock(
				target,
				async () => {
					entered = true;
				},
				{ timeoutMs: 100 },
			),
		).rejects.toBeInstanceOf(FileLockTimeoutError);
		expect(entered).toBe(false);
		expect(child.exitCode).toBeNull();
		child.kill("SIGKILL");
		await child.exited;
		expect(await withFileLock(target, async () => "released")).toBe("released");
	});

	it("the kernel releases a killed owner without deleting the lock inode", async () => {
		const target = tempTarget();
		const marker = `${target}.entered`;
		const child = holder(
			target,
			`await Bun.write(${JSON.stringify(marker)}, "ready"); await Bun.sleep(60000);`,
		);
		await waitForFile(marker);
		const inode = statSync(`${target}.lock.v2`).ino;
		child.kill("SIGKILL");
		await child.exited;
		expect(await withFileLock(target, async () => "recovered")).toBe(
			"recovered",
		);
		expect(statSync(`${target}.lock.v2`).ino).toBe(inode);
	});

	it("serializes simultaneous processes modifying the same snapshot", async () => {
		const target = tempTarget();
		writeFileSync(target, "0");
		const code = `const value = Number(await Bun.file(${JSON.stringify(target)}).text()); await Bun.sleep(30); await Bun.write(${JSON.stringify(target)}, String(value + 1));`;
		const processes = Array.from({ length: 8 }, () => holder(target, code));
		expect(await Promise.all(processes.map((child) => child.exited))).toEqual(
			Array(8).fill(0),
		);
		expect(readFileSync(target, "utf8")).toBe("8");
	});
});

describe("withFileLockSync", () => {
	it("shares the lock with withFileLock and runs once it is free", async () => {
		const target = tempTarget();
		const held = `${target}.held`;
		const release = `${target}.release`;
		const child = holder(
			target,
			`const { existsSync, writeFileSync } = require("node:fs");
			writeFileSync(${JSON.stringify(held)}, "");
			while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(5);`,
		);
		await waitForFile(held);
		expect(() =>
			withFileLockSync(target, () => "early", { timeoutMs: 50 }),
		).toThrow(FileLockTimeoutError);
		writeFileSync(release, "");
		await child.exited;
		expect(withFileLockSync(target, () => "free")).toBe("free");
	});
});
