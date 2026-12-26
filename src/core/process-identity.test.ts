import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
	checkProcessIdentitiesAsync,
	checkProcessIdentityAsync,
	matchesProcessIdentityAsync,
	processIdentityMatcherAsync,
	readProcessIdentitiesAsync,
	readProcessIdentity,
} from "./process-identity";
import {
	createProcessIdentityCache,
	readProcessIdentities,
} from "./process-identity-sync";
import { shellQuote } from "./shell-quote";
import { envWith, fakeBinary, useTempDirs } from "./test-env.testing";

const tempDir = useTempDirs();

/** The pid of a process that ran and exited. */
async function exitedPid(): Promise<number> {
	const child = Bun.spawn([process.execPath, "--eval", ""], {
		stdout: "ignore",
		stderr: "ignore",
	});
	await child.exited;
	return child.pid;
}

describe("asynchronous identity inspection", () => {
	it.skipIf(process.platform === "linux")(
		"preserves partial ps output and keeps unknown liveness separate from strict matching",
		async () => {
			const root = tempDir("buncargo partial ps ");
			const script = join(root, "ps.ts");
			writeFileSync(
				script,
				`if (!process.env.EMPTY_PS) console.log(process.argv.at(-1).split(",")[0] + " Wed Sep 30 12:00:00 2026"); process.exit(1);`,
			);
			fakeBinary(
				root,
				"ps",
				`exec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`,
			);
			const harness = `
			import { readProcessIdentitiesAsync, processIdentityMatcherAsync, matchesProcessIdentityAsync } from ${JSON.stringify(import.meta.path.replace(".test.ts", ".ts"))};
			const identities = await readProcessIdentitiesAsync([process.pid,99999999]);
			process.env.EMPTY_PS = "1";
			const matches = await processIdentityMatcherAsync([{pid:process.pid,processIdentity:"v2:unreadable"}]);
			console.log(JSON.stringify({hasSelf:identities.has(process.pid),hasMissing:identities.has(99999999),alive:matches({pid:process.pid,processIdentity:"v2:unreadable"}),strict:await matchesProcessIdentityAsync(process.pid,"v2:unreadable")}));
		`;
			const child = Bun.spawn([process.execPath, "--eval", harness], {
				stdout: "pipe",
				stderr: "pipe",
				env: envWith({
					EMPTY_PS: "",
					PATH: root + delimiter + process.env.PATH,
				}),
			});
			const [stdout, stderr, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
			expect(JSON.parse(stdout)).toEqual({
				hasSelf: true,
				hasMissing: false,
				alive: true,
				strict: false,
			});
		},
	);
	it("shares identity format and strict/liveness policy with synchronous readers", async () => {
		const exited = await exitedPid();
		const identities = await readProcessIdentitiesAsync([
			process.pid,
			process.pid,
			exited,
			0,
			1,
			-1,
		]);
		const identity = identities.get(process.pid);
		expect(identity).toBe(readProcessIdentity(process.pid));
		expect(identities.size).toBe(1);
		expect(await matchesProcessIdentityAsync(process.pid, identity)).toBe(true);
		expect(await matchesProcessIdentityAsync(process.pid, "v2:wrong")).toBe(
			false,
		);
		const matches = await processIdentityMatcherAsync([
			{ pid: process.pid },
			{ pid: exited },
		]);
		const owner = (processIdentity?: string) => ({
			pid: process.pid,
			processIdentity,
		});
		expect(matches(owner(identity))).toBe(true);
		expect(matches(owner("v2:another-process"))).toBe(false);
		// No recorded identity means "cannot compare", which must stay alive.
		expect(matches(owner())).toBe(true);
		expect(matches({ pid: exited })).toBe(false);
	});

	it("honors cancellation even for an empty request", async () => {
		const signal = AbortSignal.abort(new Error("cancel identities"));
		await expect(readProcessIdentitiesAsync([], signal)).rejects.toThrow(
			"cancel identities",
		);
		await expect(
			checkProcessIdentityAsync(process.pid, undefined, signal),
		).rejects.toThrow("cancel identities");
	});

	it.skipIf(process.platform === "linux")(
		"cancels a slow ps without blocking timers and waits for the child to exit",
		async () => {
			const root = tempDir("buncargo async ps ");
			const script = join(root, "slow.ts");
			writeFileSync(
				script,
				`await Bun.write(${JSON.stringify(join(root, "pid"))}, String(process.pid)); await Bun.sleep(60000);`,
			);
			fakeBinary(
				root,
				"ps",
				`exec ${shellQuote(process.execPath)} ${shellQuote(script)}\n`,
			);
			const harness = `
			import { readProcessIdentitiesAsync } from ${JSON.stringify(import.meta.path.replace(".test.ts", ".ts"))};
			const controller = new AbortController();
			const result = readProcessIdentitiesAsync([process.pid], controller.signal).catch(error => error);
			const deadline = performance.now() + 3000;
			while (!(await Bun.file(${JSON.stringify(join(root, "pid"))}).exists())) {
				if (performance.now() > deadline) throw new Error("ps did not start");
				await Bun.sleep(5);
			}
			const pid = Number(await Bun.file(${JSON.stringify(join(root, "pid"))}).text());
			controller.abort(new Error("cancel slow ps"));
			const error = await result;
			let alive = true; try { process.kill(pid, 0); } catch { alive = false; }
			console.log(JSON.stringify({message:error.message,alive}));
		`;
			const child = Bun.spawn([process.execPath, "--eval", harness], {
				stdout: "pipe",
				stderr: "pipe",
				env: envWith({ PATH: root + delimiter + process.env.PATH }),
			});
			const [stdout, stderr, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
			expect(JSON.parse(stdout)).toEqual({
				message: "cancel slow ps",
				alive: false,
			});
		},
	);
});

describe("readProcessIdentities", () => {
	it("answers for several pids at once, including this process and its parent", () => {
		const pids = [process.pid, process.ppid].filter((pid) => pid > 1);
		const identities = readProcessIdentities(pids);
		for (const pid of pids) expect(identities.get(pid)).toBeString();
	});

	// `ps` may exit non-zero over the missing pid; it still printed the live one.
	it("reads the live pid from a batch that also asks about an exited one, which it omits", async () => {
		const exited = await exitedPid();
		const identities = readProcessIdentities([process.pid, exited]);
		expect(identities.get(process.pid)).toBeString();
		expect(identities.has(exited)).toBe(false);
	});

	it("ignores pids no process can have and an empty request", () => {
		expect(readProcessIdentities([]).size).toBe(0);
		expect(readProcessIdentities([0, 1, -5, 1.5]).size).toBe(0);
	});
});

describe("checkProcessIdentitiesAsync", () => {
	it("checks a list in its order, telling a gone process from a reused pid", async () => {
		const gone = await exitedPid();
		const identity = readProcessIdentity(process.pid);
		expect(
			await checkProcessIdentitiesAsync([
				{ pid: process.pid, identity },
				{ pid: gone, identity: "v2:gone" },
				{ pid: process.pid, identity: "v2:not-this-process" },
				{ pid: process.pid },
				{ pid: 1.5, identity: "v2:not-a-pid" },
			]),
		).toEqual(["match", "mismatch", "mismatch", "match", "mismatch"]);
	});
});

describe("liveness over a list that contains a bad pid", () => {
	// The registry keeps the pids of finished runs, and one pid `ps` rejects
	// made it refuse the whole batch. Every live run then read as dead, which
	// is what the sweep acts on.
	const NOT_A_PID = 2 ** 22;

	it("still reads the live process's identity", async () => {
		const identity = readProcessIdentity(process.pid);
		const bad = { pid: NOT_A_PID, processIdentity: "gone" };
		const live = { pid: process.pid, processIdentity: identity };
		const matches = await processIdentityMatcherAsync([bad, live]);
		expect(matches(live)).toBe(true);
		expect(matches(bad)).toBe(false);
	});
});

describe("identity across environments", () => {
	it("is the same whatever locale and time zone the reader runs in", () => {
		const script = `import { readProcessIdentity } from ${JSON.stringify(
			`${import.meta.dir}/process-identity.ts`,
		)}; process.stdout.write(readProcessIdentity(${process.pid}) ?? "");`;
		const foreign = spawnSync(process.execPath, ["--eval", script], {
			encoding: "utf8",
			env: envWith({
				LANG: "da_DK.UTF-8",
				LC_ALL: "da_DK.UTF-8",
				TZ: "Asia/Tokyo",
			}),
		});
		expect(foreign.stdout).toBe(readProcessIdentity(process.pid) ?? "");
		expect(foreign.stdout).toStartWith("v2:");
	});
});

describe("createProcessIdentityCache", () => {
	it("reads a live pid once, and again only after it was seen dead", () => {
		const reads: number[][] = [];
		const alive = new Set([101, 202]);
		const identities = createProcessIdentityCache({
			read: (pids) => {
				reads.push([...pids]);
				return new Map(pids.map((pid) => [pid, `v2:${pid}`]));
			},
			isAlive: (pid) => alive.has(pid),
		});

		expect(identities([101, 202])).toEqual(
			new Map([
				[101, "v2:101"],
				[202, "v2:202"],
			]),
		);
		expect(identities([101, 202])).toEqual(
			new Map([
				[101, "v2:101"],
				[202, "v2:202"],
			]),
		);
		expect(reads).toEqual([[101, 202]]);

		alive.delete(101);
		expect(identities([101, 202])).toEqual(new Map([[202, "v2:202"]]));
		alive.add(101);
		identities([101, 202]);
		expect(reads).toEqual([[101, 202], [101]]);
	});

	it("asks again for a pid whose identity could not be read", () => {
		const reads: number[][] = [];
		const identities = createProcessIdentityCache({
			read: (pids) => {
				reads.push([...pids]);
				return new Map();
			},
			isAlive: () => true,
		});
		identities([303]);
		identities([303]);
		expect(reads).toEqual([[303], [303]]);
	});
});
