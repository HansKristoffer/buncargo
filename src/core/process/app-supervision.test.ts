import { expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { freePorts, until, useTempDirs } from "../test-env.testing";
import {
	AppSupervision,
	type SupervisedApp,
	stopDevServers,
} from "./app-supervision";
import { isProcessAlive } from "./lifecycle";
import { canBindPort } from "./port-probe";
import { workerApp } from "./supervised-app.testing";
import { DEFAULT_STOP_GRACE_MS } from "./terminate";

const tempDir = useTempDirs();

const serverOn = (port: number): SupervisedApp => ({
	...workerApp,
	worker: false,
	checked: true,
	port,
});

function child() {
	return spawn(process.execPath, ["--eval", "setInterval(() => {}, 1000)"], {
		detached: true,
		stdio: "ignore",
	});
}

/**
 * A launcher that starts a detached server on `port`, runs `also`, and exits 0
 * once the server has written its pid to `marker`. Returns how to spawn it.
 */
async function detachingLauncher(port: number, also = "") {
	const root = tempDir("buncargo-detaching-");
	const marker = join(root, "listener.pid");
	await Bun.write(
		join(root, "listener.ts"),
		`Bun.serve({ port: ${port}, fetch: () => new Response("ok") }); await Bun.write(${JSON.stringify(marker)}, String(process.pid));`,
	);
	await Bun.write(
		join(root, "launcher.ts"),
		`import { spawn } from "node:child_process"; const app = spawn(process.execPath, ["listener.ts"], { detached: true, stdio: "ignore" }); app.unref(); ${also} while (!(await Bun.file(${JSON.stringify(marker)}).exists())) await Bun.sleep(10); process.exit(0);`,
	);
	const launch = () =>
		spawn(process.execPath, ["launcher.ts"], {
			cwd: root,
			detached: true,
			stdio: "ignore",
		});
	return { root, marker, launch };
}

it("keeps supervision alive across replacement of its last child", async () => {
	const session = new AppSupervision({ worker: workerApp });
	let replacementPid: number | undefined;
	try {
		await session.register("worker", child());
		const first = session.pids.worker;
		const watching = session.wait().catch(() => {});
		session.setSpawner("worker", async () => child());
		await session.restart("worker");
		replacementPid = session.pids.worker;
		if (replacementPid === undefined)
			throw new Error("Replacement did not have a pid");
		expect(replacementPid).not.toBe(first);
		expect(session.controller.signal.aborted).toBe(false);
		expect(isProcessAlive(replacementPid)).toBe(true);
		await session.stop();
		await watching;
		expect(isProcessAlive(replacementPid)).toBe(false);
	} finally {
		await session.stop();
	}
});

it("never respawns a child when stop arrives while it is being retired", async () => {
	const session = new AppSupervision({ worker: workerApp });
	let spawns = 0;
	try {
		await session.register("worker", child());
		session.setSpawner("worker", async () => {
			spawns++;
			return child();
		});
		const replacing = session.restart("worker").catch(() => {});
		await session.stop();
		await replacing;
		expect(spawns).toBe(0);
		const pid = session.pids.worker;
		if (pid === undefined) throw new Error("Worker did not have a pid");
		expect(isProcessAlive(pid)).toBe(false);
	} finally {
		await session.stop();
	}
});

it("adopts detached listeners after replacements and warns once per app", async () => {
	const [port] = freePorts(1);
	const { marker, launch } = await detachingLauncher(port);
	const adopted: number[] = [];
	const warnings: string[] = [];
	const session = new AppSupervision(
		{ web: serverOn(port) },
		{
			onPhase: (_name, life, _previous, event) => {
				if (event.type === "adopted" && life.pid) adopted.push(life.pid);
			},
			onNotice: (_name, text) => warnings.push(text),
		},
	);
	try {
		await session.register("web", child());
		session.setSpawner("web", async () => {
			await rm(marker, { force: true });
			return launch();
		});
		for (const count of [1, 2]) {
			await session.restart("web");
			await until(() => adopted.length >= count, { what: "the adoption" });
			expect(adopted).toHaveLength(count);
			expect(session.pids.web).toBe(adopted[count - 1]);
			expect((await fetch(`http://localhost:${port}`)).status).toBe(200);
		}
		expect(
			warnings.filter((line) => line.includes("the app detached")),
		).toHaveLength(1);
		await session.stop();
		await expect(fetch(`http://localhost:${port}`)).rejects.toThrow();
	} finally {
		await session.stop();
	}
}, 15000);

it("runs concurrent restarts of one app one after another, coalescing a waiting one", async () => {
	const session = new AppSupervision({ web: workerApp });
	let spawned = 0;
	// Only the replacements: the original child is not counted.
	let live = 0;
	let overlap = false;
	try {
		await session.register("web", child());
		const watching = session.wait().catch(() => {});
		session.setSpawner("web", async () => {
			spawned++;
			// Retire has to have finished: only one copy may hold the port.
			if (live !== 0) overlap = true;
			live++;
			const replacement = child();
			replacement.once("exit", () => live--);
			return replacement;
		});
		// Requests before the first has begun join it.
		await Promise.all([session.restart("web"), session.restart("web")]);
		expect(spawned).toBe(1);
		// One arriving mid-restart waits for it instead of racing it.
		const running = session.restart("web");
		await Bun.sleep(0);
		await Promise.all([running, session.restart("web")]);
		expect(spawned).toBe(3);
		expect(overlap).toBe(false);
		expect(session.controller.signal.aborted).toBe(false);
		await session.stop();
		await watching;
	} finally {
		await session.stop();
	}
});

// A restarted app reads its named URL from the routes registry as its config
// loads, so the route `onPhase` claims back has to be there before it spawns.
it("spawns the replacement only once what onPhase returned for `restarting` has settled", async () => {
	let release = () => {};
	let released = false;
	const reclaimed = new Promise<void>((resolve) => {
		release = () => {
			released = true;
			resolve();
		};
	});
	const session = new AppSupervision(
		{ web: workerApp },
		{
			onPhase: (_name, life) =>
				life.phase === "restarting" ? reclaimed : undefined,
		},
	);
	const spawnedBeforeRelease: boolean[] = [];
	try {
		const original = child();
		await session.register("web", original);
		const watching = session.wait().catch(() => {});
		session.setSpawner("web", async () => {
			spawnedBeforeRelease.push(!released);
			return child();
		});
		// Released on the task after the retire ends. A spawn that does not
		// wait for it follows the retire within the same task, before it.
		const retire = session.retire.bind(session);
		session.retire = async (app, name) => {
			await retire(app, name);
			setTimeout(release, 0);
		};
		await session.restart("web");
		expect(isProcessAlive(original.pid ?? 0)).toBe(false);
		expect(spawnedBeforeRelease).toEqual([false]);
		await session.stop();
		await watching;
	} finally {
		await session.stop();
	}
});

/**
 * A child that ignores SIGTERM, so only the SIGKILL after its grace stops it.
 * Resolves once the handler is installed: a SIGTERM before that still kills.
 */
async function stubborn() {
	const app = spawn(
		process.execPath,
		[
			"--eval",
			"process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)",
		],
		{ detached: true, stdio: ["ignore", "pipe", "ignore"] },
	);
	await new Promise<void>((resolve) =>
		app.stdout.once("data", () => resolve()),
	);
	return app;
}

it("stops each app after its own grace, not the default", async () => {
	const session = new AppSupervision({
		emulators: { ...workerApp, graceMs: 50 },
	});
	try {
		await session.register("emulators", await stubborn());
		const pid = session.pids.emulators;
		if (pid === undefined) throw new Error("App did not have a pid");
		const asked = performance.now();
		await session.stop();
		expect(isProcessAlive(pid)).toBe(false);
		expect(performance.now() - asked).toBeLessThan(DEFAULT_STOP_GRACE_MS);
	} finally {
		await session.stop();
	}
});

it("replaces an app after its own grace on restart", async () => {
	const session = new AppSupervision({
		emulators: { ...workerApp, graceMs: 50 },
	});
	try {
		await session.register("emulators", await stubborn());
		const first = session.pids.emulators;
		session.setSpawner("emulators", async () => child());
		const asked = performance.now();
		await session.restart("emulators");
		expect(performance.now() - asked).toBeLessThan(DEFAULT_STOP_GRACE_MS);
		if (first === undefined) throw new Error("App did not have a pid");
		expect(isProcessAlive(first)).toBe(false);
	} finally {
		await session.stop();
	}
});

it("ends the run when a restart cannot replace an essential app", async () => {
	const failures: string[] = [];
	const session = new AppSupervision(
		{ web: workerApp },
		{
			onPhase: (name, life) => {
				if (life.end?.failure?.kind === "restart") failures.push(name);
			},
		},
	);
	try {
		await session.register("web", child());
		const watching = session.wait().then(
			() => undefined,
			(error: Error) => error.message,
		);
		session.setSpawner("web", async () => {
			throw new Error("spawn failed");
		});
		await expect(session.restart("web")).rejects.toThrow("spawn failed");
		expect(failures).toEqual(["web"]);
		expect(await watching).toBe(
			'App "web" could not be restarted: spawn failed',
		);
	} finally {
		await session.stop();
	}
});

it("parks an optional app whose replacement failed, and still stops by its pids", async () => {
	const session = new AppSupervision({ web: { ...workerApp, optional: true } });
	try {
		await session.register("web", child());
		const watching = session.wait().then(
			() => "ended",
			() => "ended",
		);
		session.setSpawner("web", async () => {
			throw new Error("spawn failed");
		});
		await expect(session.restart("web")).rejects.toThrow("spawn failed");
		// Parked: the run waits for a restart rather than ending.
		expect(session.controller.signal.aborted).toBe(false);
		// What a library caller holds is how the session is found and stopped.
		await stopDevServers({ ...session.pids });
		expect(
			await Promise.race([watching, Bun.sleep(5000).then(() => "running")]),
		).toBe("ended");
	} finally {
		await session.stop();
	}
});

it("stops a detached server whose launcher a restart retires mid-adoption", async () => {
	const [port] = freePorts(1);
	const { marker, launch } = await detachingLauncher(port);
	const adopted: number[] = [];
	const session = new AppSupervision(
		{ web: serverOn(port) },
		{
			onPhase: (_name, life, _previous, event) => {
				if (event.type === "adopted" && life.pid) adopted.push(life.pid);
			},
		},
	);
	try {
		const launcher = launch();
		await session.register("web", launcher);
		session.setSpawner("web", async () => child());
		// Right after the supervisor starts looking for the server it left.
		const restarted = new Promise<boolean>((resolve, reject) =>
			launcher.once("exit", () => {
				session.restart("web").then(resolve, reject);
			}),
		);
		expect(await restarted).toBe(true);
		const listener = Number(await Bun.file(marker).text());
		await until(() => adopted.length > 0 || !isProcessAlive(listener), {
			what: "the listener to be adopted or stopped",
		});
		expect(adopted).toEqual([]);
		expect(isProcessAlive(listener)).toBe(false);
		expect(session.pids.web).not.toBe(listener);
	} finally {
		await session.stop();
		// Detached and unref'd: if the session missed it, it holds the port
		// past this test. Stopped by the pid it recorded, and nothing else.
		if (await Bun.file(marker).exists()) {
			const listener = Number(await Bun.file(marker).text());
			if (listener > 1 && isProcessAlive(listener))
				process.kill(listener, "SIGKILL");
		}
	}
}, 15000);

it("stops what is left of a launcher's group after the app's own grace", async () => {
	const [port] = freePorts(1);
	const { root, launch } = await detachingLauncher(
		port,
		'spawn(process.execPath, ["stubborn.ts"], { stdio: "ignore" }).unref();',
	);
	const stubbornPid = join(root, "stubborn.pid");
	await Bun.write(
		join(root, "stubborn.ts"),
		`process.on("SIGTERM", () => {}); await Bun.write(${JSON.stringify(stubbornPid)}, String(process.pid)); setInterval(() => {}, 1000);`,
	);
	let adopted = false;
	const session = new AppSupervision(
		{ web: { ...serverOn(port), graceMs: 50 } },
		{
			onPhase: (_name, _life, _previous, event) => {
				adopted ||= event.type === "adopted";
			},
		},
	);
	try {
		await session.register("web", launch());
		await until(async () => adopted && (await Bun.file(stubbornPid).exists()), {
			what: "the adoption",
			timeoutMs: 10_000,
		});
		const asked = performance.now();
		await session.stop();
		expect(performance.now() - asked).toBeLessThan(DEFAULT_STOP_GRACE_MS);
		const pid = Number(await Bun.file(stubbornPid).text());
		expect(isProcessAlive(pid)).toBe(false);
	} finally {
		await session.stop();
	}
}, 15000);

it("stops one essential app via stopApp() without ending the session and restarts it cleanly", async () => {
	const session = new AppSupervision({ web: workerApp });
	try {
		await session.register("web", child());
		session.setSpawner("web", async () => child());
		const firstPid = session.pids.web;
		if (firstPid === undefined) throw new Error("App did not have a pid");

		let settled = false;
		void session.wait().then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);

		expect(await session.stopApp("web")).toBe(true);
		expect(isProcessAlive(firstPid)).toBe(false);
		expect(session.life("web").phase).toBe("down");
		expect(session.life("web").end?.verdict).toBe("stopped");
		expect(session.life("web").standing).toBe("parked");
		expect(await session.stopApp("web")).toBe(false);
		// Session stays alive waiting for restart rather than terminating the run.
		await Bun.sleep(20);
		expect(settled).toBe(false);

		expect(await session.restart("web", "requested")).toBe(true);
		const secondPid = session.pids.web;
		expect(secondPid).toBeDefined();
		expect(secondPid).not.toBe(firstPid);
		expect(session.life("web").phase).toBe("starting");
	} finally {
		await session.stop();
	}
});

it("refuses stopApp() for an essential app still booting an initial startup wave", async () => {
	const session = new AppSupervision({ web: workerApp });
	try {
		await session.register("web", child());
		expect(session.life("web").phase).toBe("starting");
		expect(await session.stopApp("web")).toBe(false);
		expect(session.life("web").phase).toBe("starting");
	} finally {
		await session.stop();
	}
});

it("returns from stop once a child still exiting has let go of the app's extra port", async () => {
	const [port, extra] = freePorts(2);
	// The Firebase emulator UI: started in a group of its own, it closes its
	// port a moment after the CLI that started it is gone.
	const ui = `require("node:net").createServer().listen(${extra}, "127.0.0.1"); const parent = process.ppid; setInterval(() => { if (process.ppid !== parent) setTimeout(() => process.exit(0), 300); }, 20);`;
	const cli = `const ui = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(ui)}], { detached: true, stdio: "ignore" }); ui.unref(); setInterval(() => {}, 1000);`;
	const session = new AppSupervision({
		firebase: { ...serverOn(port), extraPorts: [extra] },
	});
	try {
		await session.register(
			"firebase",
			spawn(process.execPath, ["-e", cli], { detached: true, stdio: "ignore" }),
		);
		await until(() => !canBindPort(extra), {
			what: "the UI to listen",
			timeoutMs: 10_000,
		});
		await session.stop();
		expect(canBindPort(extra)).toBe(true);
	} finally {
		await session.stop();
	}
});

/** A session with one `stopDescendants` app, and what it cleared and said. */
function stopDescendantsApp() {
	const [port, extra] = freePorts(2);
	const notices: string[] = [];
	const cleared: (readonly number[])[] = [];
	const session = new AppSupervision(
		{
			firebase: {
				...serverOn(port),
				checked: false,
				extraPorts: [extra],
				stopDescendants: true,
			},
		},
		{
			keepOthersOnFailure: true,
			onNotice: (_name, text) => notices.push(text),
			clearLeftovers: async (ports) => {
				cleared.push(ports);
				return [extra];
			},
		},
	);
	return { session, notices, cleared, port, extra };
}

it("clears what a stopDescendants app left when its process exits on its own", async () => {
	// A CLI that dies on its own (killed, crashed): a worker in its group and
	// a server in a group of its own both outlive it.
	const worker = "setInterval(() => {}, 1000)";
	const cli = `
const { spawn } = require("node:child_process");
const worker = spawn(process.execPath, ["-e", ${JSON.stringify(worker)}], { stdio: "ignore" });
console.log("worker " + worker.pid);
setTimeout(() => process.exit(1), 300);
`;
	const { session, notices, cleared, port, extra } = stopDescendantsApp();
	try {
		const cliProcess = spawn(process.execPath, ["-e", cli], {
			detached: true,
			stdio: ["ignore", "pipe", "ignore"],
		});
		let output = "";
		cliProcess.stdout?.on("data", (data: Buffer) => {
			output += data.toString();
		});
		const exited = new Promise((resolve) => cliProcess.once("exit", resolve));
		await session.register("firebase", cliProcess);
		await exited;

		// The notice comes once both the ports and the group are done.
		await until(() => notices.length > 0, {
			what: "the notice",
			timeoutMs: 10_000,
		});
		const workerPid = Number(/worker (\d+)/.exec(output)?.[1]);
		expect(workerPid).toBeGreaterThan(0);
		expect(isProcessAlive(workerPid)).toBe(false);
		expect(cleared).toEqual([[port, extra]]);
		expect(notices.join("\n")).toContain(
			`App "firebase" exited with 1; stopped what it left on port ${extra}`,
		);
		expect(session.life("firebase").end).toMatchObject({
			detail: "exit 1",
			unasked: true,
		});
	} finally {
		await session.stop();
	}
});

// `buncargo stop firebase` stops the suite's descendants itself, and this run
// raced it to the same holders, then said the clean stop left them.
it("clears after a stopDescendants app stopped with SIGTERM without a notice", async () => {
	const { session, notices, cleared, port, extra } = stopDescendantsApp();
	try {
		const cliProcess = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1000)"],
			{ detached: true, stdio: "ignore" },
		);
		const exited = new Promise((resolve) => cliProcess.once("exit", resolve));
		await session.register("firebase", cliProcess);
		cliProcess.kill("SIGTERM");
		await exited;

		await until(() => cleared.length > 0, {
			what: "the clearing",
			timeoutMs: 10_000,
		});
		// Waits for the exit's handling, the clearing included.
		await session.stop();
		expect(cleared).toEqual([[port, extra]]);
		expect(
			notices.filter((text) => text.includes("stopped what it left")),
		).toEqual([]);
	} finally {
		await session.stop();
	}
});
