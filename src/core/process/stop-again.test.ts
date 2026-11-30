import { describe, expect, it } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { readProcessIdentityAsync } from "../process-identity";
import { freePorts } from "../test-env.testing";
import { AppSupervision, type SupervisedApp } from "./app-supervision";
import { isProcessAlive } from "./lifecycle";
import { canBindPort } from "./port-owner";
import { type StopAgainTarget, watchForStopAgain } from "./stop-again";
import { terminateProcessGroup } from "./terminate";

const PATTERN = /emulators: Shutting down emulators\./;

function fakeDeps() {
	const kills: [number, NodeJS.Signals][] = [];
	const timers: { callback: () => void; ms: number }[] = [];
	return {
		kills,
		timers,
		deps: {
			kill: (pid: number, signal: NodeJS.Signals) => {
				kills.push([pid, signal]);
			},
			setTimer: (callback: () => void, ms: number) => {
				timers.push({ callback, ms });
			},
		},
	};
}

const running: StopAgainTarget = { pid: 42, exitCode: null, signalCode: null };

describe("watchForStopAgain", () => {
	it("passes output through untouched when the app sets no stopAgain", () => {
		const onText = (_text: string) => {};
		expect(
			watchForStopAgain(
				undefined,
				() => running,
				onText,
				() => {},
			),
		).toBe(onText);
	});

	it("signals the group again only once the line is complete, after afterMs", () => {
		const { kills, timers, deps } = fakeDeps();
		const seen: string[] = [];
		const sent: number[] = [];
		const onText = watchForStopAgain(
			{ pattern: PATTERN, afterMs: 2500 },
			() => running,
			(text) => seen.push(text),
			(ms) => sent.push(ms),
			deps,
		);
		if (!onText) throw new Error("expected a wrapped callback");

		// The export runs first; nothing is signalled while it does.
		onText("i  emulators: Received SIGTERM for the first time.\n");
		onText("i  Export complete\n");
		onText("i  emulators: Shutting down emu");
		expect(timers).toHaveLength(0);

		onText("lators.\n");
		expect(timers.map((timer) => timer.ms)).toEqual([2500]);
		expect(kills).toEqual([]);

		timers[0]?.callback();
		expect(kills).toEqual([[42, "SIGTERM"]]);
		expect(sent).toEqual([2500]);
		expect(seen.join("")).toContain("Shutting down emulators.");

		// The line again (a second stop): never a third signal.
		onText("i  emulators: Shutting down emulators.\n");
		expect(timers).toHaveLength(1);
	});

	it("defaults to 2 s and sends nothing to a process that already exited", () => {
		const { kills, timers, deps } = fakeDeps();
		const exited: StopAgainTarget = { pid: 42, exitCode: 0, signalCode: null };
		const onText = watchForStopAgain(
			{ pattern: PATTERN },
			() => exited,
			undefined,
			() => {},
			deps,
		);
		onText?.("emulators: Shutting down emulators.\n");
		expect(timers.map((timer) => timer.ms)).toEqual([2000]);
		timers[0]?.callback();
		expect(kills).toEqual([]);
	});
});

/**
 * A stand-in for `firebase emulators:start`: a server it runs detached (a
 * JVM) on `port`, and on the first SIGTERM an export, the shutdown line and
 * then a minute's wait (the Functions emulator's queue), unless a second
 * SIGTERM forces it out, which leaves the server running.
 */
function emulatorCli(port: number): string {
	const jvm = `require("node:net").createServer().listen(${port}, "127.0.0.1"); setInterval(() => {}, 1000);`;
	return `
const jvm = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(jvm)}], { detached: true, stdio: "ignore" });
jvm.unref();
console.log("jvm " + jvm.pid);
let signals = 0;
let shuttingDown = false;
process.on("SIGTERM", () => {
	signals++;
	if (signals === 1) {
		console.log("i  emulators: Received SIGTERM for the first time.");
		setTimeout(() => {
			console.log("i  Export complete");
			shuttingDown = true;
			console.log("i  emulators: Shutting down emulators.");
			console.log("i  functions: Waiting for all functions to finish...");
		}, 300);
		setTimeout(() => process.exit(0), 60000);
		return;
	}
	console.log(shuttingDown ? "forced out" : "second signal before the shutdown line");
	process.exit(0);
});
setInterval(() => {}, 1000);
`;
}

/** Spawns the stand-in with `stopAgain` read from its output, as `dev` does. */
async function spawnEmulators(port: number) {
	let output = "";
	let child: ChildProcess | undefined;
	const onText = watchForStopAgain(
		{ pattern: PATTERN, afterMs: 300 },
		() => child,
		(text) => {
			output += text;
		},
		() => {},
	);
	child = spawn(process.execPath, ["-e", emulatorCli(port)], {
		detached: true,
		stdio: ["ignore", "pipe", "pipe"],
	});
	child.stdout?.on("data", (data: Buffer) => onText?.(data.toString()));

	const deadline = performance.now() + 10_000;
	while (canBindPort(port) || !/jvm \d+/.test(output)) {
		if (performance.now() > deadline) throw new Error("JVM never listened");
		await Bun.sleep(20);
	}
	const jvm = Number(/jvm (\d+)/.exec(output)?.[1]);
	return { child, jvm, output: () => output };
}

const emulatorsApp = (port: number): SupervisedApp => ({
	optional: false,
	worker: false,
	checked: false,
	attached: false,
	port: freePorts(1)[0],
	extraPorts: [port],
	graceMs: 60_000,
	stopDescendants: true,
});

describe("stopAgain on a CLI that waits a minute on its first SIGTERM", () => {
	it("stops the run in seconds, after the export, leaving nothing on the port", async () => {
		const [port = 0] = freePorts(1);
		const { child, jvm, output } = await spawnEmulators(port);
		const session = new AppSupervision({ firebase: emulatorsApp(port) });
		try {
			await session.register("firebase", child as never, {
				probation: false,
			});
			const started = performance.now();
			await session.stop();

			expect(performance.now() - started).toBeLessThan(10_000);
			expect(output()).toMatch(/Export complete[\s\S]*forced out/);
			expect(output()).not.toContain("before the shutdown line");
			expect(isProcessAlive(jvm)).toBe(false);
			expect(canBindPort(port)).toBe(true);
		} finally {
			await session.stop();
			if (isProcessAlive(jvm)) process.kill(jvm, "SIGKILL");
		}
	}, 20_000);

	it("holds when the first signal comes from outside (`buncargo stop <app>`)", async () => {
		const [port = 0] = freePorts(1);
		const { child, jvm, output } = await spawnEmulators(port);
		try {
			const pid = child.pid ?? 0;
			const identity = await readProcessIdentityAsync(pid);
			if (!identity) throw new Error("no identity for the stand-in");

			const started = performance.now();
			expect(
				await terminateProcessGroup(pid, identity, 60_000, {
					descendants: true,
				}),
			).toBe(true);

			expect(performance.now() - started).toBeLessThan(10_000);
			expect(output()).toContain("forced out");
			expect(isProcessAlive(jvm)).toBe(false);
		} finally {
			if (child.pid && isProcessAlive(child.pid))
				process.kill(-child.pid, "SIGKILL");
			if (isProcessAlive(jvm)) process.kill(jvm, "SIGKILL");
		}
	}, 20_000);
});
