import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { readProcessIdentityAsync } from "../process-identity";
import { freePorts, until } from "../test-env.testing";
import { AppSupervision, type SupervisedApp } from "./app-supervision";
import { isProcessAlive } from "./lifecycle";
import { canBindPort } from "./port-probe";
import { type StopAgainTarget, watchForStopAgain } from "./stop-again";
import { terminateOwnedProcess, terminateProcessGroup } from "./terminate";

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
	it("reads no output when the app sets no stopAgain", () => {
		expect(
			watchForStopAgain(
				undefined,
				() => running,
				() => {},
			),
		).toBeUndefined();
	});

	it("signals the group again only once the line is complete, after afterMs", () => {
		const { kills, timers, deps } = fakeDeps();
		const sent: number[] = [];
		const onText = watchForStopAgain(
			{ pattern: PATTERN, afterMs: 2500 },
			() => running,
			(ms) => sent.push(ms),
			deps,
		);
		if (!onText) throw new Error("expected an output listener");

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
 * A stand-in for `firebase emulators:start` with a detached server (a JVM).
 * On the first SIGTERM it starts an export, prints the shutdown line and
 * waits a minute (the Functions emulator's queue), unless a second
 * SIGTERM forces it out, which leaves the server running.
 */
function emulatorCli(): string {
	// A readiness probe that binds the port can win the race with the JVM.
	// Let the JVM claim its own port and report it once it's listening.
	const jvm = `
const server = require("node:net").createServer();
server.listen(0, "127.0.0.1", () => console.log("jvm " + process.pid + " " + server.address().port));
`;
	return `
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
const jvm = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(jvm)}], {
	detached: true, stdio: ["ignore", "inherit", "inherit"],
});
jvm.unref();
setInterval(() => {}, 1000);
`;
}

/** Spawns the stand-in with `stopAgain` read from its output, as `dev` does. */
async function spawnEmulators() {
	const child = spawn(process.execPath, ["-e", emulatorCli()], {
		detached: true,
		stdio: ["ignore", "pipe", "inherit"],
	});
	let output = "";
	const stopAgain = watchForStopAgain(
		{ pattern: PATTERN, afterMs: 300 },
		() => child,
		() => {},
	);
	child.stdout.on("data", (data: Buffer) => {
		output += data.toString();
		stopAgain?.(data.toString());
	});

	try {
		const [, pid, boundPort] = await until(
			() => /jvm (\d+) (\d+)\n/.exec(output) ?? undefined,
			{ what: "the JVM to listen", timeoutMs: 10_000 },
		);
		const port = Number(boundPort);
		expect(canBindPort(port)).toBe(false);
		return { child, jvm: Number(pid), port, output: () => output };
	} catch (error) {
		await terminateOwnedProcess(child, 0, {
			initialSignal: "SIGKILL",
			descendants: true,
		});
		throw error;
	}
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
		const { child, jvm, port, output } = await spawnEmulators();
		const session = new AppSupervision({ firebase: emulatorsApp(port) });
		try {
			await session.register("firebase", child, {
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
		const { child, jvm, output } = await spawnEmulators();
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
