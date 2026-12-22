import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { toError } from "hanzio";
import { resolveApps } from "../../config/resolve";
import {
	fakeRuntime,
	runtimeContainer,
} from "../../container-runtime/fake-runtime.testing";
import type { AppReadyTools, ResolvedApp } from "../../types";
import { waitForDevServers } from "../network";
import { startFakeInfisical } from "../secrets/fake-infisical.testing";
import { clearScopeSecretsCache } from "../secrets/fetch";
import {
	fakeBinary,
	freePorts,
	NOT_CI,
	until,
	useEnv,
	useTempDirs,
	useTempHome,
	withEnv,
} from "../test-env.testing";
import type { AppLife } from "./app-lifecycle";
import {
	clearLeftovers,
	type SessionControls,
	type StartDevServersOptions,
	startDevServers,
	stopDevServers,
} from "./dev-servers";
import { type PortOwner, signalProcessTree } from "./port-owner";
import { RunOutput } from "./run-output";

const LONG = { timeoutMs: 10_000 };

// Every run a test starts is stopped after it, however it ends, before its
// temporary directories go (hooks run in the order they are registered).
// Stopping several apps' process groups outlasts the default hook timeout
// on a slow runner, so the hook gets the budget the tests themselves have.
const runs: Record<string, number>[] = [];
afterEach(async () => {
	for (const pids of runs.splice(0)) await stopDevServers(pids);
}, 20_000);
const tempDir = useTempDirs();

/** {@link startDevServers} as a run calls it, for apps with no computed env. */
function startServers(
	apps: Record<string, ResolvedApp>,
	root: string,
	ports: Record<string, number>,
	options: Partial<StartDevServersOptions>,
) {
	return startDevServers(apps, root, () => ({}), ports, {
		waitForHealth: (app, signal) =>
			waitForDevServers(app, ports, { verbose: false, signal }),
		...options,
	});
}

/** {@link startServers}, with the run stopped after the test. */
async function start(...args: Parameters<typeof startServers>) {
	const pids = await startServers(...args);
	runs.push(pids);
	return pids;
}

/** What a library run that fails once its start has returned says on the console. */
function reportedFailures(): string[] {
	const failures: string[] = [];
	spyOn(console, "error").mockImplementation((error) => {
		failures.push(toError(error).message);
	});
	return failures;
}
afterEach(() => {
	mock.restore();
});

/** The failure (did not come up, could not be restarted) this step recorded. */
function newFailure(life: AppLife, previous: AppLife) {
	const failure = life.end?.failure;
	return failure !== previous.end?.failure ? failure : undefined;
}

describe("startDevServers", () => {
	it("starts on a port the wave's snapshot found held by a process that has since exited", async () => {
		const root = tempDir("buncargo-process-");
		const [port] = freePorts(1);
		// Read while the previous run's UI was still exiting, outside the checkout.
		const exiting: PortOwner = {
			kind: "process",
			pids: [999_999],
			command: "node",
			cwd: "/elsewhere",
		};
		const pids = await start(
			resolveApps({
				ui: {
					port,
					healthEndpoint: false,
					devCommand: "bun -e 'setInterval(() => {}, 60000)'",
				},
			}),
			root,
			{ ui: port },
			{
				verbose: false,
				waitForExit: false,
				initialPortOwners: { owner: () => exiting, isBusy: () => true },
			},
		);
		expect(typeof pids.ui).toBe("number");
	});

	it("skips healthEndpoint: false / devCommand: false and honors attach", async () => {
		const root = tempDir("buncargo-process-");
		const [skipPort, silentPort, attachPort] = freePorts(3);
		const marker = join(root, "attached.txt");
		const pids = await start(
			resolveApps({
				skipped: { port: skipPort, devCommand: false },
				silent: {
					port: silentPort,
					healthEndpoint: false,
					devCommand: "bun -e 'setInterval(() => {}, 60000)'",
				},
			}),
			root,
			{ skipped: skipPort, silent: silentPort },
			{ verbose: false, waitForExit: false },
		);

		expect(pids.skipped).toBeUndefined();
		expect(typeof pids.silent).toBe("number");

		await startServers(
			resolveApps({
				app: {
					port: attachPort,
					healthEndpoint: false,
					devCommand: `bun -e ${JSON.stringify(`await Bun.write(${JSON.stringify(marker)}, process.argv[1] ?? "")`)}`,
				},
			}),
			root,
			{ app: attachPort },
			{
				verbose: false,
				attach: "app",
				extraArgs: ["from-attach"],
				waitForExit: true,
				waitForHealth: async () => {},
			},
		);

		expect(await Bun.file(marker).text()).toBe("from-attach");
	});
});

/**
 * The injection used to live in `startAppServers`, which `buncargo dev` does
 * not call: it spawns through `startDevServers` itself, so the whole feature
 * was dead code for the CLI. Asserting it at this function is the point: it is
 * the one both spawn paths share.
 */
describe("startDevServers secret injection", () => {
	// Secrets and sessions are cached under HOME.
	useTempHome();
	useEnv({ BUNCARGO_INFISICAL_PATH: undefined });

	it("injects an app's Infisical secrets under its computed env", async () => {
		const root = tempDir("buncargo-secrets-spawn-");
		const infisical = startFakeInfisical();
		infisical.projects.p1 = {
			secrets: { OPENAI_API_KEY: "sk-project", PORT: "9999", BLANK: "" },
		};
		process.env.BUNCARGO_INFISICAL_PATH = infisical.cliPath;
		const marker = join(root, "env.json");
		const [port] = freePorts(1);
		const secrets = { projectId: "p1", siteUrl: infisical.siteUrl };

		try {
			await startDevServers(
				resolveApps({
					api: {
						port,
						healthEndpoint: false,
						devCommand: `bun -e ${JSON.stringify(
							`await Bun.write(${JSON.stringify(marker)}, JSON.stringify({ secret: process.env.OPENAI_API_KEY ?? null, port: process.env.PORT ?? null, blank: process.env.BLANK ?? null }))`,
						)}`,
						secrets,
					},
				}),
				root,
				() => ({ PORT: String(port) }),
				{ api: port },
				{
					verbose: false,
					waitForExit: true,
					waitForHealth: async () => {},
				},
			);

			expect(JSON.parse(await Bun.file(marker).text())).toEqual({
				secret: "sk-project",
				// The computed env wins over a key of the same name.
				port: String(port),
				// An empty export is left out, so the app's own loader still fetches.
				blank: null,
			});

			// A required key nobody provides stops the run before anything spawns.
			await expect(
				startServers(
					resolveApps({
						api: {
							port,
							healthEndpoint: false,
							devCommand: "exit 0",
							secrets: {
								...secrets,
								required: ["OPENAI_API_KEY", "STRIPE_KEY"],
							},
						},
					}),
					root,
					{ api: port },
					{ verbose: false, waitForExit: true, waitForHealth: async () => {} },
				),
			).rejects.toThrow("api: STRIPE_KEY");
		} finally {
			clearScopeSecretsCache();
			infisical.stop();
		}
	});
});

describe("startDevServers ordering, prebuild and captures", () => {
	it("starts after health, prebuilds first, and restarts on a capture", async () => {
		const root = tempDir("buncargo-order-");
		const [apiPort] = freePorts(1);
		const log = join(root, "events.log");
		const append = (line: string) =>
			`bun -e ${JSON.stringify(`require("node:fs").appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(`${line}\n`)})`)}`;
		const captures: string[] = [];

		await start(
			resolveApps({
				api: {
					port: apiPort,
					devCommand: `${append("api spawned")} && bun -e 'Bun.serve({ port: ${apiPort}, fetch: () => new Response("ok") }); setInterval(() => {}, 60000)'`,
				},
				// Would log "api down" if it spawned before api answered.
				web: {
					kind: "worker",
					startAfter: ["api"],
					devCommand: `bun -e 'fetch("http://localhost:${apiPort}/").then(() => require("node:fs").appendFileSync(${JSON.stringify(log)}, "web saw api\\n"), () => require("node:fs").appendFileSync(${JSON.stringify(log)}, "api down\\n")); setInterval(() => {}, 60000)'`,
				},
				ext: {
					kind: "worker",
					prebuild: append("ext prebuilt"),
					// Printed after a pause: an app that has not spawned yet gets the
					// new value anyway, so only a running one is restarted.
					devCommand: `${append("ext spawned")} && sleep 1 && echo 'Using URL: https://one.example/api/rpc' && sleep 60`,
					captures: {
						url: { pattern: /Using URL:\s*(\S+)/, as: "publicUrl" },
					},
				},
				dependent: {
					kind: "worker",
					restartOn: ["captured.url"],
					devCommand: `${append("dependent spawned")} && sleep 60`,
				},
			}),
			root,
			{ api: apiPort },
			{
				verbose: false,
				waitForExit: false,
				onCapture: (app, captured) => {
					captures.push(`${app}:${captured.name}=${captured.value}`);
					return ["captured.url"];
				},
			},
		);

		const events = async () =>
			(await Bun.file(log).exists())
				? (await Bun.file(log).text()).split("\n")
				: [];
		// The restart and web's own fetch race each other: wait for both.
		const lines = await until(async () => {
			const lines = await events();
			return (
				lines.filter((line) => line === "dependent spawned").length >= 2 &&
				(lines.includes("web saw api") || lines.includes("api down")) &&
				lines
			);
		}, LONG);

		expect(lines).toContain("web saw api");
		expect(lines).not.toContain("api down");
		expect(lines.indexOf("ext prebuilt")).toBeLessThan(
			lines.indexOf("ext spawned"),
		);
		expect(captures).toEqual(["ext:url=https://one.example"]);
		// Spawned once, then again when the value it restarts on arrived.
		expect(lines.filter((line) => line === "dependent spawned")).toHaveLength(
			2,
		);
	}, 20_000);
});

describe("stopDevServers", () => {
	it("returns after a library run's apps' last words are printed", async () => {
		const root = tempDir("buncargo-last-words-");
		const [port] = freePorts(1);
		let printed = "";
		const write = spyOn(process.stdout, "write").mockImplementation(
			(chunk: string | Uint8Array) => {
				printed += String(chunk);
				return true;
			},
		);
		try {
			// Interactive with no terminal to attach to, so it gets a screen; its
			// goodbye has no newline, so only the screen's final flush emits it.
			const script = `process.on("SIGTERM", () => { process.stdout.write("last words"); process.exit(0); }); console.log("started"); setInterval(() => {}, 60000);`;
			const pids = await start(
				resolveApps({
					app: {
						port,
						healthEndpoint: false,
						interactive: true,
						devCommand: `bun -e ${JSON.stringify(script)}`,
					},
				}),
				root,
				{ app: port },
				{ verbose: false, waitForExit: false },
			);
			await until(() => printed.includes("started"), LONG);

			await stopDevServers(pids);
			expect(Bun.stripANSI(printed)).toContain("last words");
		} finally {
			write.mockRestore();
		}
	}, 20_000);
});

describe("detached app supervision", () => {
	it("adopts a daemonized listener and stops it with the session", async () => {
		const root = tempDir("buncargo-detached-");
		const [port] = freePorts(1);
		const marker = join(root, "child.pid");
		await Bun.write(
			join(root, "child.ts"),
			`Bun.serve({ port: ${port}, fetch: () => new Response("ok") }); await Bun.write(${JSON.stringify(marker)}, String(process.pid));`,
		);
		await Bun.write(
			join(root, "parent.ts"),
			`import { spawn } from "node:child_process"; const child = spawn(process.execPath, ["child.ts"], { detached: true, stdio: "ignore" }); child.unref(); while (!(await Bun.file(${JSON.stringify(marker)}).exists())) await Bun.sleep(10);`,
		);
		const spawned: number[] = [];
		const exits: string[] = [];
		try {
			const pids = await start(
				resolveApps({ app: { port, devCommand: "bun parent.ts" } }),
				root,
				{ app: port },
				{
					verbose: false,
					skipContainers: true,
					onAppPhase: (name, life, previous) => {
						if (life.pid !== undefined && life.pid !== previous.pid)
							spawned.push(life.pid);
						if (life.phase === "down") exits.push(name);
					},
				},
			);
			const childPid = Number(await Bun.file(marker).text());
			await until(() => pids.app === childPid, { what: "the adopted pid" });
			expect(spawned).toHaveLength(2);
			expect(exits).toEqual([]);
			await stopDevServers(pids);
			await expect(fetch(`http://localhost:${port}`)).rejects.toThrow();
		} finally {
			if (await Bun.file(marker).exists()) {
				try {
					signalProcessTree(Number(await Bun.file(marker).text()), "SIGKILL");
				} catch {}
			}
		}
	}, 15000);

	it("reports a clean exit that leaves no listener", async () => {
		const exits: (number | null)[] = [];
		const [port] = freePorts(1);
		await startServers(
			resolveApps({
				app: { port, devCommand: "exit 0", healthEndpoint: false },
			}),
			process.cwd(),
			{ app: port },
			{
				verbose: false,
				skipContainers: true,
				waitForExit: true,
				onAppPhase: (_name, life) => {
					const exit = life.end?.exit;
					if (exit) exits.push(exit.code);
				},
			},
		);
		expect(exits).toEqual([0]);
	});
});

describe("startDevServers essential: false", () => {
	it("keeps the run going when a non-essential app fails, and restarts it on request", async () => {
		const root = tempDir("buncargo-optional-");
		const marker = join(root, "ran-once");
		const output = new RunOutput({ terminals: "pty" });
		output.screenSize = () => ({ cols: 80, rows: 10 });
		const states: string[] = [];
		output.subscribe({
			state: (app, { state }) => states.push(`${app}:${state}`),
		});
		const flaky = `bun -e ${JSON.stringify(
			`const f = ${JSON.stringify(marker)}; if (!(await Bun.file(f).exists())) { await Bun.write(f, "1"); console.log("build error: boom"); process.exit(1); } console.log("tty", process.stdout.isTTY); setInterval(() => {}, 60000);`,
		)}`;
		const pids = await start(
			resolveApps({
				keeper: {
					kind: "worker",
					devCommand: "bun -e 'setInterval(() => {}, 60000)'",
				},
				flaky: { kind: "worker", essential: false, devCommand: flaky },
			}),
			root,
			{},
			{ verbose: false, waitForExit: false, output },
		);
		await until(() => states.includes("flaky:failed"));
		expect(output.tail("flaky")).toContain("build error: boom");
		expect(processExists(pids.keeper)).toBe(true);

		await output.controls?.restart("flaky");
		await until(() => output.tail("flaky").includes("tty true"));
		await until(() => output.states.get("flaky")?.state === "ready");
		expect(processExists(pids.keeper)).toBe(true);
	});
});

describe("startDevServers non-essential crash on start", () => {
	it("reports a worker that dies while it is being claimed, and keeps the run", async () => {
		const root = tempDir("buncargo-optional-crash-");
		const output = new RunOutput({ terminals: "pipe" });
		const pids = await start(
			resolveApps({
				keeper: {
					kind: "worker",
					devCommand: "bun -e 'setInterval(() => {}, 60000)'",
				},
				// Gone before its birth identity can be read.
				crash: { kind: "worker", essential: false, devCommand: "exit 3" },
			}),
			root,
			{},
			{ verbose: false, waitForExit: false, output },
		);
		await until(() => output.states.get("crash")?.state === "failed");
		expect(output.states.get("crash")).toMatchObject({
			state: "failed",
			detail: "exit 3",
		});
		expect(processExists(pids.keeper)).toBe(true);
	});
});

describe("startDevServers non-essential crash under a terminal", () => {
	useEnv({ PATH: process.env.PATH });

	it("never reports a worker ready once its exit has been seen", async () => {
		const root = tempDir("buncargo-optional-pty-");
		// A slow `ps`: on macOS the worker is gone before its birth identity is
		// read, the path that used to report it ready. Linux reads /proc, so
		// there it may still be alive when claimed, and then ready is true.
		const bin = join(root, "bin");
		await mkdir(bin);
		fakeBinary(bin, "ps", 'sleep 0.3\nexec /bin/ps "$@"\n');
		process.env.PATH = `${bin}:${process.env.PATH}`;
		const output = new RunOutput({ terminals: "pty" });
		output.screenSize = () => ({ cols: 80, rows: 10 });
		const states: string[] = [];
		output.subscribe({
			state: (app, { state }) => states.push(`${app}:${state}`),
		});
		const events: string[] = [];
		await start(
			resolveApps({
				keeper: {
					kind: "worker",
					devCommand: "bun -e 'setInterval(() => {}, 60000)'",
				},
				crash: { kind: "worker", essential: false, devCommand: "exit 3" },
			}),
			root,
			{},
			{
				verbose: false,
				waitForExit: false,
				output,
				onAppPhase: (name, life) => {
					if (life.phase === "ready") events.push(`ready:${name}`);
					if (life.phase === "down") events.push(`exit:${name}`);
				},
			},
		);
		await until(() => output.states.get("crash")?.state === "failed");
		// Ready, if at all, only while the process was still alive.
		const exit = events.indexOf("exit:crash");
		expect(exit).toBeGreaterThan(-1);
		expect(events.slice(exit)).not.toContain("ready:crash");
	});
});

describe("startDevServers non-essential readiness", () => {
	it("never reports an app ready after it has exited", async () => {
		const root = tempDir("buncargo-optional-ready-");
		// flaky exits only once its health check has begun. Exiting at once, it
		// can be gone before its birth identity is read (a slow `ps` on macOS),
		// and then no check starts at all: nothing would finish after the exit.
		const exitNow = join(root, "exit-now");
		const output = new RunOutput({ terminals: "pipe" });
		const ready: string[] = [];
		const flakyExited = Promise.withResolvers<void>();
		const flakyChecked = Promise.withResolvers<void>();
		const [port] = freePorts(1);
		await start(
			resolveApps({
				keeper: {
					kind: "worker",
					devCommand: "bun -e 'setInterval(() => {}, 60000)'",
				},
				flaky: {
					port,
					essential: false,
					devCommand: `bun -e ${JSON.stringify(`setInterval(() => { if (require("node:fs").existsSync(${JSON.stringify(exitNow)})) process.exit(1); }, 10)`)}`,
				},
			}),
			root,
			{ flaky: port },
			{
				verbose: false,
				waitForExit: false,
				output,
				onAppPhase: (name, life) => {
					if (life.phase === "ready") ready.push(name);
					if (name === "flaky" && life.phase === "down") flakyExited.resolve();
				},
				// A slow check: it finishes after flaky is already gone.
				waitForHealth: async (wave, signal) => {
					if (!("flaky" in wave)) return;
					try {
						await writeFile(exitNow, "");
						await flakyExited.promise;
						signal?.throwIfAborted();
					} finally {
						flakyChecked.resolve();
					}
				},
			},
		);
		await flakyChecked.promise;
		// Whatever the finished check would report runs before the next turn.
		await new Promise((resolve) => setImmediate(resolve));
		expect(output.states.get("flaky")?.state).toBe("failed");
		expect(ready).not.toContain("flaky");
	});
});

function processExists(pid: number | undefined): boolean {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

describe("startDevServers prebuild", () => {
	it("has stopped an aborted prebuild by the time it rejects", async () => {
		const root = tempDir("buncargo-prebuild-abort-");
		const output = new RunOutput({ terminals: "pipe" });
		const controller = new AbortController();
		const { promise: prebuildPid, resolve } = Promise.withResolvers<number>();
		output.subscribe({
			line: (line) => {
				const match = /^prebuild (\d+)$/.exec(line.text);
				if (match) resolve(Number(match[1]));
			},
		});
		const run = startServers(
			resolveApps({
				api: {
					kind: "worker",
					// Takes a moment to go: rejecting at once would leave it running.
					prebuild: `trap "sleep 0.3; exit 1" TERM; echo prebuild $$; while :; do sleep 0.05; done`,
					devCommand: "bun -e 'setInterval(() => {}, 60000)'",
				},
			}),
			root,
			{},
			{
				verbose: false,
				waitForExit: false,
				output,
				signal: controller.signal,
			},
		);
		void run.catch(() => {});
		const pid = await prebuildPid;
		controller.abort();
		await expect(run).rejects.toThrow();
		expect(processExists(pid)).toBe(false);
	});
});

describe("startDevServers restart", () => {
	const silent = "bun -e 'setInterval(() => {}, 60000)'";

	it("parks an app a restart could not replace, until a restart brings it back", async () => {
		const root = tempDir("buncargo-restart-failed-");
		await mkdir(join(root, "api"));
		const output = new RunOutput({ terminals: "pipe" });
		const restartFailures: string[] = [];
		const failures = reportedFailures();
		const pids = await start(
			resolveApps({
				keeper: { kind: "worker", devCommand: silent },
				api: { kind: "worker", cwd: "api", devCommand: silent },
			}),
			root,
			{},
			{
				verbose: false,
				waitForExit: false,
				output,
				keepOthersOnFailure: true,
				onAppPhase: (name, life, previous) => {
					if (newFailure(life, previous)?.kind === "restart")
						restartFailures.push(name);
				},
			},
		);
		// Its working directory is gone: the replacement cannot spawn.
		await rm(join(root, "api"), { recursive: true });
		await expect(output.controls?.restart("api")).rejects.toThrow();
		expect(output.states.get("api")).toMatchObject({
			state: "failed",
			restartable: true,
		});
		// What the CLI marks `failed` in the run registry.
		expect(restartFailures).toEqual(["api"]);

		await mkdir(join(root, "api"));
		await output.controls?.restart("api");
		await until(() => output.states.get("api")?.state === "ready", LONG);
		expect(processExists(pids.keeper)).toBe(true);
		expect(failures).toEqual([]);
	});

	it("fails the run when a restart cannot replace an essential app", async () => {
		const root = tempDir("buncargo-restart-ends-");
		await mkdir(join(root, "api"));
		const failures = reportedFailures();
		const output = new RunOutput({ terminals: "pipe" });
		const pids = await start(
			resolveApps({
				keeper: { kind: "worker", devCommand: silent },
				api: { kind: "worker", cwd: "api", devCommand: silent },
			}),
			root,
			{},
			{
				verbose: false,
				waitForExit: false,
				output,
			},
		);
		await rm(join(root, "api"), { recursive: true });
		await expect(output.controls?.restart("api")).rejects.toThrow();
		// Not a run left waiting on an app that is gone.
		await until(() => failures.length > 0, LONG);
		expect(failures[0]).toContain('App "api" could not be restarted');
		await until(() => !processExists(pids.keeper), LONG);
	});

	it("fails a run that spares its apps when its only app does not come back up after a restart", async () => {
		const root = tempDir("buncargo-restart-silent-");
		const [port] = freePorts(1);
		// Ready the first time, never the second.
		let checks = 0;
		const output = new RunOutput({ terminals: "pipe" });
		const failures = reportedFailures();
		await start(
			resolveApps({ api: { port, devCommand: silent } }),
			root,
			{ api: port },
			{
				verbose: false,
				waitForExit: false,
				output,
				keepOthersOnFailure: true,
				waitForHealth: async () => {
					checks++;
					if (checks > 1) throw new Error("api did not respond");
				},
			},
		);
		await output.controls?.restart("api");
		await until(() => failures.length > 0, LONG);
		expect(failures).toHaveLength(1);
		expect(output.states.get("api")?.state).not.toBe("ready");
	});

	it.each([true, false])(
		"waits for the replacement of an app restarted while its wave waits on it (spares the others: %p)",
		async (keepOthersOnFailure) => {
			const root = tempDir("buncargo-restart-booting-");
			const [api, web] = freePorts(2);
			const output = new RunOutput({ terminals: "pipe" });
			const rows: string[] = [];
			output.subscribe({
				state: (app, { state }) => rows.push(`${app}:${state}`),
			});
			const isBooting = Promise.withResolvers<void>();
			let checks = 0;
			const starting = start(
				resolveApps({
					api: { port: api, devCommand: silent },
					web: { port: web, startAfter: ["api"], devCommand: silent },
				}),
				root,
				{ api, web },
				{
					verbose: false,
					waitForExit: false,
					output,
					keepOthersOnFailure,
					// Its first process never answers; its replacement does.
					waitForHealth: async (apps, signal) => {
						if (!("api" in apps) || ++checks > 1) return;
						isBooting.resolve();
						await new Promise((_, reject) =>
							signal?.addEventListener("abort", () => reject(signal.reason)),
						);
					},
				},
			);
			await isBooting.promise;
			expect(await output.controls?.restart("api")).toBe(true);
			await starting;
			expect(rows.filter((row) => !row.endsWith("starting"))).toEqual([
				"api:ready",
				"web:ready",
			]);
		},
		15_000,
	);

	it("ends at once when the run is stopped while an app restarts in its wave", async () => {
		const root = tempDir("buncargo-restart-stopped-");
		const [api] = freePorts(1);
		const output = new RunOutput({ terminals: "pipe" });
		const run = new AbortController();
		const starting = startServers(
			resolveApps({ api: { port: api, devCommand: silent } }),
			root,
			{ api },
			{
				verbose: false,
				waitForExit: false,
				output,
				signal: run.signal,
				keepOthersOnFailure: true,
				waitForHealth: async (_app, signal) => {
					void output.controls?.restart("api").catch(() => {});
					await new Promise((_, reject) =>
						signal?.addEventListener("abort", () => reject(signal.reason)),
					);
				},
				onAppPhase: (_name, life) => {
					if (life.phase === "restarting") run.abort(new Error("stopped"));
				},
			},
		);
		await expect(starting).rejects.toThrow("stopped");
	});

	it("leaves the row of an app as it was when the run has ended", async () => {
		const root = tempDir("buncargo-restart-ended-");
		const output = new RunOutput({ terminals: "pipe" });
		const pids = await start(
			resolveApps({ api: { kind: "worker", devCommand: silent } }),
			root,
			{},
			{ verbose: false, waitForExit: false, output },
		);
		expect(output.states.get("api")?.state).toBe("ready");
		await stopDevServers(pids);
		await output.controls?.restart("api");
		expect(output.states.get("api")?.state).toBe("ready");
	});

	it("never lets a late exit report land on the process that replaced it", async () => {
		const root = tempDir("buncargo-restart-late-");
		const marker = join(root, "ran-once");
		const output = new RunOutput({ terminals: "pipe" });
		// An exit is shown once the app's screen has drawn its last words.
		// This one takes until the replacement has spawned.
		const replaced = Promise.withResolvers<void>();
		const screen = output.screen("flaky");
		const drawn = screen.flush.bind(screen);
		screen.flush = () => replaced.promise.then(drawn);
		const flaky = `bun -e ${JSON.stringify(
			`const f = ${JSON.stringify(marker)}; if (!(await Bun.file(f).exists())) { await Bun.write(f, "1"); process.exit(1); } setInterval(() => {}, 60000);`,
		)}`;
		const [port] = freePorts(1);
		let spawns = 0;
		await start(
			resolveApps({
				keeper: { kind: "worker", devCommand: silent },
				flaky: {
					port,
					essential: false,
					healthEndpoint: false,
					devCommand: flaky,
				},
			}),
			root,
			{ flaky: port },
			{
				verbose: false,
				waitForExit: false,
				output,
				// Restarted the moment its exit is seen, before it is shown.
				onAppPhase: (name, life, previous) => {
					if (name !== "flaky") return;
					if (life.phase === "down" && previous.phase !== "down")
						void output.controls?.restart("flaky");
					const spawned = life.pid !== previous.pid;
					if (spawned && ++spawns === 2) replaced.resolve();
				},
			},
		);
		await replaced.promise;
		// The old process's exit has been shown, or dropped, by now.
		await screen.flush();
		await until(() => output.states.get("flaky")?.state === "ready", LONG);
		await screen.flush();
		expect(output.states.get("flaky")?.state).toBe("ready");
	}, 20_000);
});

describe("startDevServers keepOthersOnFailure", () => {
	const serve = (port: number) =>
		`bun -e 'Bun.serve({ port: ${port}, fetch: () => new Response("ok") }); setInterval(() => {}, 60000)'`;
	const silent = "bun -e 'setInterval(() => {}, 60000)'";

	it("stops the app that never came up and keeps the healthy one", async () => {
		const root = tempDir("buncargo-keep-others-");
		// Both from the OS: a port next to a free one can be anything's, and a
		// stranger answering on marketing's port would read as marketing up.
		const [api, marketing] = freePorts(2);
		const output = new RunOutput({ terminals: "pty" });
		output.screenSize = () => ({ cols: 80, rows: 10 });
		const failed: string[] = [];
		const { promise: marketingFailed, resolve: markFailed } =
			Promise.withResolvers<void>();
		const pids = await start(
			resolveApps({
				api: { port: api, devCommand: serve(api) },
				marketing: {
					port: marketing,
					healthTimeout: 500,
					devCommand: silent,
				},
			}),
			root,
			{ api, marketing },
			{
				verbose: false,
				waitForExit: false,
				output,
				keepOthersOnFailure: true,
				onAppPhase: (name, life, previous) => {
					if (!newFailure(life, previous)) return;
					failed.push(name);
					if (name === "marketing") markFailed();
				},
			},
		);
		// The start can return before marketing's health check gives up.
		await marketingFailed;
		expect(failed).toEqual(["marketing"]);
		expect(processExists(pids.api)).toBe(true);
		await until(() => output.states.get("marketing")?.state === "failed");
		expect(output.states.get("marketing")?.restartable).toBe(true);
	}, 15000);

	it("shows an app that exits 0 before it came up failed on its row and in the registry alike", async () => {
		// The registry read the exit `failed` (it never came up) while the TUI
		// row read it `stopped (exit 0)` until the wave settled.
		const root = tempDir("buncargo-keep-others-exit0-");
		const [api, web] = freePorts(2);
		const output = new RunOutput({ terminals: "pty" });
		const rows: string[] = [];
		const registry: string[] = [];
		output.subscribe({
			state: (app, { state }) => {
				if (app === "web" && state !== "starting") rows.push(state);
			},
		});
		await start(
			resolveApps({
				api: { port: api, devCommand: serve(api) },
				web: { port: web, devCommand: "exit 0" },
			}),
			root,
			{ api, web },
			{
				verbose: false,
				waitForExit: false,
				output,
				keepOthersOnFailure: true,
				onAppPhase: (name, life) => {
					if (name === "web" && life.end) registry.push(life.end.verdict);
				},
			},
		);
		await output.screen("web").flush();
		expect(rows.length).toBeGreaterThan(0);
		expect(new Set(rows)).toEqual(new Set(["failed"]));
		expect(new Set(registry)).toEqual(new Set(["failed"]));
		expect(output.states.get("web")?.restartable).toBe(true);
	}, 15000);

	it("marks an app ready as it comes up, while another of its wave never does", async () => {
		// The sparing wait reported nothing until every app settled: `api`'s
		// row said `starting` for all of `web`'s health timeout.
		const root = tempDir("buncargo-ready-each-");
		const [api, web] = freePorts(2);
		const output = new RunOutput({ terminals: "pipe" });
		const run = new AbortController();
		const apiReady = Promise.withResolvers<string | undefined>();
		const starting = startServers(
			resolveApps({
				api: { port: api, devCommand: silent },
				web: { port: web, devCommand: silent },
			}),
			root,
			{ api, web },
			{
				verbose: false,
				waitForExit: false,
				output,
				signal: run.signal,
				keepOthersOnFailure: true,
				// `web` never answers.
				waitForHealth: (app, signal) =>
					"api" in app
						? Promise.resolve()
						: new Promise((_, reject) =>
								signal?.addEventListener("abort", () => reject(signal.reason)),
							),
				onAppPhase: (name, life) => {
					if (name === "api" && life.phase === "ready")
						apiReady.resolve(output.states.get("web")?.state);
				},
			},
		);
		try {
			expect(await apiReady.promise).toBe("starting");
			expect(output.states.get("api")?.state).toBe("ready");
		} finally {
			run.abort(new Error("test over"));
			await starting.catch(() => {});
		}
	});

	it("still fails the run when nothing came up, or a later app waits on it", async () => {
		const root = tempDir("buncargo-keep-others-");
		// Both from the OS: the port next to a free one can be anything's.
		const [port, nextPort] = freePorts(2);
		await expect(
			startServers(
				resolveApps({
					only: { port, healthTimeout: 300, devCommand: silent },
				}),
				root,
				{ only: port },
				{ verbose: false, waitForExit: false, keepOthersOnFailure: true },
			),
		).rejects.toThrow("did not respond");

		await expect(
			startServers(
				resolveApps({
					base: { port, healthTimeout: 300, devCommand: silent },
					next: {
						port: nextPort,
						startAfter: ["base"],
						devCommand: serve(nextPort),
					},
				}),
				root,
				{ base: port, next: nextPort },
				{ verbose: false, waitForExit: false, keepOthersOnFailure: true },
			),
		).rejects.toThrow("next starts after base");
	}, 15000);

	it("parks an app that crashes at boot, and a restart that brings it up makes it essential again", async () => {
		const root = tempDir("buncargo-keep-others-crash-");
		const [api, web] = freePorts(2);
		const marker = join(root, "ran-once");
		// Crashes the first time, serves the second.
		const crashOnce = `bun -e ${JSON.stringify(
			`const f = ${JSON.stringify(marker)}; if (!(await Bun.file(f).exists())) { await Bun.write(f, "1"); process.exit(1); } Bun.serve({ port: ${web}, fetch: () => new Response("ok") }); setInterval(() => {}, 60000);`,
		)}`;
		const output = new RunOutput({ terminals: "pipe" });
		const failed: string[] = [];
		const runFailures = reportedFailures();
		const pids = await start(
			resolveApps({
				api: { port: api, devCommand: serve(api) },
				web: { port: web, devCommand: crashOnce },
			}),
			root,
			{ api, web },
			{
				verbose: false,
				waitForExit: false,
				output,
				keepOthersOnFailure: true,
				onAppPhase: (name, life, previous) => {
					if (newFailure(life, previous)) failed.push(name);
				},
			},
		);
		expect(failed).toEqual(["web"]);
		expect(processExists(pids.api)).toBe(true);
		await until(() => output.states.get("web")?.restartable === true, LONG);
		expect(output.states.get("web")?.state).toBe("failed");

		await output.controls?.restart("web");
		await until(() => output.states.get("web")?.state === "ready", LONG);
		expect(runFailures).toEqual([]);

		// Up again, so its falling over is the run's end like any essential app's.
		signalProcessTree(pids.web, "SIGKILL");
		await until(() => runFailures.length > 0, LONG);
		expect(runFailures[0]).toContain('App "web" exited');
	}, 20_000);

	it("parks an essential worker that crashes at boot, like any app on probation", async () => {
		const root = tempDir("buncargo-keep-others-worker-");
		const [api] = freePorts(1);
		const output = new RunOutput({ terminals: "pipe" });
		const failed: string[] = [];
		const runFailures = reportedFailures();
		const pids = await start(
			resolveApps({
				api: { port: api, devCommand: serve(api) },
				queue: { kind: "worker", devCommand: "exit 3" },
			}),
			root,
			{ api },
			{
				verbose: false,
				waitForExit: false,
				output,
				// The wave settles only once the crash was seen: a worker that
				// outlives it is up, and its crash ends the run.
				waitForHealth: async () => {
					await until(
						() => output.states.get("queue")?.state === "failed",
						LONG,
					);
				},
				keepOthersOnFailure: true,
				onAppPhase: (name, life, previous) => {
					if (newFailure(life, previous)) failed.push(name);
				},
			},
		);
		await until(() => output.states.get("queue")?.state === "failed", LONG);
		expect(failed).toEqual(["queue"]);
		expect(runFailures).toEqual([]);
		expect(processExists(pids.api)).toBe(true);
	}, 20_000);
});

describe("startDevServers apps that never come up", () => {
	const serve = (port: number) =>
		`bun -e 'Bun.serve({ port: ${port}, fetch: () => new Response("ok") }); setInterval(() => {}, 60000)'`;
	const silent = "bun -e 'setInterval(() => {}, 60000)'";

	it("stops a non-essential app that never answers and says why", async () => {
		const root = tempDir("buncargo-side-failed-");
		const [port] = freePorts(1);
		const output = new RunOutput({ terminals: "pipe" });
		const failed: string[] = [];
		const pids = await start(
			resolveApps({
				keeper: { kind: "worker", devCommand: silent },
				side: {
					port,
					essential: false,
					healthTimeout: 300,
					devCommand: silent,
				},
			}),
			root,
			{ side: port },
			{
				verbose: false,
				waitForExit: false,
				output,
				onAppPhase: (name, life, previous) => {
					if (newFailure(life, previous)) failed.push(name);
				},
			},
		);
		const side = pids.side;
		await until(() => output.states.get("side")?.state === "failed", LONG);
		expect(output.states.get("side")).toMatchObject({
			detail: expect.stringContaining("did not respond"),
			restartable: true,
		});
		await until(() => failed.includes("side"), LONG);
		expect(failed).toEqual(["side"]);
		// Stopped once it is said to have failed.
		await until(() => !processExists(side), LONG);
		expect(processExists(pids.keeper)).toBe(true);
	}, 15_000);

	it("brings a reused app's row up, and leaves it running when it fails its check", async () => {
		const root = tempDir("buncargo-reused-");
		const [api, web, admin] = freePorts(3);
		// This project's containers serve web and admin; only web answers.
		const container = Bun.serve({ port: web, fetch: () => new Response("ok") });
		const runtime = fakeRuntime({
			containers: async () => [
				runtimeContainer({
					id: "w",
					name: "proj-web-1",
					ports: [web],
					labels: { composeProject: "proj" },
				}),
				runtimeContainer({
					id: "a",
					name: "proj-admin-1",
					ports: [admin],
					labels: { composeProject: "proj" },
				}),
			],
		});
		const output = new RunOutput({ terminals: "pipe" });
		const failed: string[] = [];
		const ready: string[] = [];
		try {
			const pids = await start(
				resolveApps({
					api: { port: api, devCommand: serve(api) },
					web: { port: web, devCommand: serve(web) },
					admin: { port: admin, healthTimeout: 300, devCommand: serve(admin) },
				}),
				root,
				{ api, web, admin },
				{
					verbose: false,
					waitForExit: false,
					output,
					runtime,
					projectName: "proj",
					keepOthersOnFailure: true,
					onAppPhase: (name, life, previous) => {
						if (newFailure(life, previous)) failed.push(name);
						if (life.phase === "ready") ready.push(name);
					},
				},
			);
			expect(pids.web).toBeUndefined();
			expect(output.states.get("web")?.state).toBe("ready");
			expect(ready).toContain("web");
			expect(failed).toEqual(["admin"]);
			expect(output.states.get("admin")).toMatchObject({
				state: "failed",
				restartable: false,
				detail: expect.stringContaining("left running"),
			});
		} finally {
			container.stop(true);
		}
	}, 15_000);

	it("refuses to start an app whose leftover process will not let go of its port", async () => {
		// The real path, as the loader gives a run: the leftover's cwd comes back
		// resolved (macOS reports /private/var for $TMPDIR's /var).
		const root = tempDir("buncargo-port-held-");
		const [port] = freePorts(1);
		const leftoverPid = join(root, "leftover.pid");
		const successorBound = join(root, "successor.bound");
		// A leftover of this checkout that, asked to stop, hands its port to a
		// successor no SIGKILL of the leftover reaches: one started apart from
		// it, already booted, that binds the port when the leftover tells it.
		await Bun.write(
			join(root, "successor.ts"),
			`process.on("SIGUSR1", async () => { Bun.serve({ port: ${port}, reusePort: true, fetch: () => new Response("successor") }); await Bun.write(${JSON.stringify(successorBound)}, ""); }); console.log("waiting"); setInterval(() => {}, 60000);`,
		);
		const successor = Bun.spawn([process.execPath, "successor.ts"], {
			cwd: root,
			stdio: ["ignore", "pipe", "ignore"],
		});
		await successor.stdout.getReader().read();
		await Bun.write(
			join(root, "leftover.ts"),
			`Bun.serve({ port: ${port}, reusePort: true, fetch: () => new Response("leftover") }); process.on("SIGTERM", async () => { process.kill(${successor.pid}, "SIGUSR1"); while (!(await Bun.file(${JSON.stringify(successorBound)}).exists())) await Bun.sleep(5); process.exit(0); }); await Bun.write(${JSON.stringify(leftoverPid)}, String(process.pid)); setInterval(() => {}, 60000);`,
		);
		const leftover = Bun.spawn([process.execPath, "leftover.ts"], {
			cwd: root,
			stdio: ["ignore", "ignore", "ignore"],
		});
		const spawned: string[] = [];
		try {
			await until(() => Bun.file(leftoverPid).exists(), {
				what: "the leftover's pid file",
			});
			const refusal = await startServers(
				resolveApps({
					web: { port, stopGraceMs: 300, devCommand: serve(port) },
				}),
				root,
				{ web: port },
				{
					verbose: false,
					waitForExit: false,
					skipContainers: true,
					onAppPhase: (name, life) => {
						if (life.pid !== undefined) spawned.push(name);
					},
				},
			).then(
				() => "",
				(error) => toError(error).message,
			);
			expect(refusal).toContain("did not stop");
			// The process that holds it now, and the command that stops it.
			expect(refusal).toContain(`\`kill ${successor.pid}\``);
			expect(spawned).toEqual([]);
		} finally {
			leftover.kill("SIGKILL");
			successor.kill("SIGKILL");
			await Promise.all([leftover.exited, successor.exited]);
		}
	}, 15_000);
});

describe("startDevServers readyWhen and interactive apps without a terminal", () => {
	it("waits for the line the app prints, and fails when it never comes", async () => {
		const root = tempDir("buncargo-ready-when-");
		const [port] = freePorts(1);
		// Nothing listens on the port: only the printed line can make it ready.
		const started = performance.now();
		const pids = await start(
			resolveApps({
				metro: {
					port,
					readyWhen: /Logs for your project/,
					devCommand: `bun -e 'setTimeout(() => console.log("Logs for your project will appear below."), 300); setInterval(() => {}, 60000)'`,
				},
			}),
			root,
			{ metro: port },
			{ verbose: false, waitForExit: false },
		);
		expect(performance.now() - started).toBeGreaterThan(250);
		await stopDevServers(pids);

		await expect(
			startServers(
				resolveApps({
					metro: {
						port,
						readyWhen: /Logs for your project/,
						healthTimeout: 400,
						devCommand: "bun -e 'setInterval(() => {}, 60000)'",
					},
				}),
				root,
				{ metro: port },
				{ verbose: false, waitForExit: false },
			),
		).rejects.toThrow("metro did not print /Logs for your project/");
	}, 15000);

	it("gives an interactive app a terminal of its own, and types into it", async () => {
		const root = tempDir("buncargo-headless-tty-");
		const output = new RunOutput({ terminals: "pipe" });
		const lines: string[] = [];
		output.subscribe({ line: (line) => lines.push(line.text) });
		await start(
			resolveApps({
				expo: {
					kind: "worker",
					interactive: true,
					devCommand: `bun -e 'console.log("tty", Boolean(process.stdin.isTTY)); process.stdin.setRawMode(true); process.stdin.on("data", (d) => console.log("key", String(d)))'`,
				},
			}),
			root,
			{},
			{ verbose: false, waitForExit: false, output },
		);
		await until(() => lines.includes("tty true"));
		output.screens.get("expo")?.input("i");
		await until(() => lines.includes("key i"));
	}, 15000);
});

describe("startDevServers apps started after startup", () => {
	const keeper = {
		kind: "worker" as const,
		devCommand: "bun -e 'setInterval(() => {}, 60000)'",
	};

	async function session(
		root: string,
		options?: Pick<StartDevServersOptions, "beforeApp">,
	) {
		const output = new RunOutput({ terminals: "pipe" });
		const spawned: string[] = [];
		let controls: SessionControls | undefined;
		const pids = await start(
			resolveApps({ keeper }),
			root,
			{},
			{
				verbose: false,
				waitForExit: false,
				keepOthersOnFailure: true,
				output,
				...options,
				onReadyWatch: (given) => {
					controls = given;
				},
				onAppPhase: (name, life, previous) => {
					if (life.pid !== undefined && life.pid !== previous.pid) {
						spawned.push(name);
					}
				},
			},
		);
		if (!controls) throw new Error("no session controls");
		return { output, spawned, pids, controls };
	}

	it("starts apps the run left out a startAfter layer at a time, and spares them", async () => {
		const root = tempDir("buncargo-late-start-");
		const run = await session(root);
		const pids = run.pids;
		const late = resolveApps({
			base: {
				kind: "worker",
				readyWhen: /base up/,
				devCommand: `bun -e 'setTimeout(() => console.log("base up"), 200); setInterval(() => {}, 60000)'`,
			},
			mobile: {
				kind: "worker",
				startAfter: ["base"],
				devCommand: `bun -e 'console.log("mobile up"); setTimeout(() => process.exit(1), 300)'`,
			},
		});

		expect(await run.controls.start(late)).toEqual(["base", "mobile"]);
		// Already the run's: a second start takes on nothing.
		expect(await run.controls.start(late)).toEqual([]);

		// Its output can arrive before its spawn is recorded: wait for that.
		await until(() => run.spawned.includes("mobile"), LONG);
		expect(run.spawned).toEqual(["keeper", "base", "mobile"]);
		expect(run.output.states.get("base")?.state).toBe("ready");

		// Its crash is spared: the run keeps going.
		await until(
			() => run.output.states.get("mobile")?.state === "failed",
			LONG,
		);
		expect(run.output.states.get("mobile")?.restartable).toBe(true);
		expect(processExists(pids.keeper)).toBe(true);
	}, 15000);

	it("fails what was still to start when a prerequisite never came up, and a restart is its first spawn", async () => {
		const root = tempDir("buncargo-late-start-fail-");
		const run = await session(root);
		const pids = run.pids;
		await run.controls.start(
			resolveApps({
				base: {
					kind: "worker",
					readyWhen: /never printed/,
					healthTimeout: 300,
					devCommand: keeper.devCommand,
				},
				mobile: {
					kind: "worker",
					startAfter: ["base"],
					devCommand: `bun -e 'console.log("mobile up"); setInterval(() => {}, 60000)'`,
				},
			}),
		);

		await until(
			() => run.output.states.get("mobile")?.state === "failed",
			LONG,
		);
		expect(run.output.states.get("mobile")?.detail).toBe(
			"mobile did not start: base did not come up",
		);
		expect(run.spawned).not.toContain("mobile");
		expect(processExists(pids.keeper)).toBe(true);

		// Two at once (`r` and `buncargo restart`) spawn it once.
		const restart = () => run.output.controls?.restart("mobile");
		expect(await Promise.all([restart(), restart()])).toEqual([true, true]);
		await until(() => run.output.tail("mobile").includes("mobile up"), LONG);
		expect(run.spawned.filter((name) => name === "mobile")).toHaveLength(1);
	}, 15000);

	it("blames the late app that could not be spawned, and leaves the one beside it running", async () => {
		const root = tempDir("buncargo-late-start-blame-");
		const run = await session(root, {
			beforeApp: (name) => {
				if (name === "broken") throw new Error("broken's setup failed");
			},
		});
		await run.controls.start(
			resolveApps({
				fine: { kind: "worker", devCommand: keeper.devCommand },
				broken: { kind: "worker", devCommand: keeper.devCommand },
				after: {
					kind: "worker",
					startAfter: ["broken"],
					devCommand: keeper.devCommand,
				},
			}),
		);

		await until(() => run.output.states.get("after")?.state === "failed", LONG);
		expect(run.output.states.get("broken")?.detail).toBe(
			"broken's setup failed",
		);
		expect(run.output.states.get("after")?.detail).toBe(
			"after did not start: broken did not come up",
		);
		await until(() => run.output.states.get("fine")?.state === "ready", LONG);
		expect(processExists(run.pids.fine)).toBe(true);
	}, 15000);
});

// `restart --wait` read nothing between "restarted" and "ready": the steps
// an app's output shows now reach the registry under the pid that printed
// them, in stream mode and the TUI, and again on each restart.
describe("startDevServers milestones", () => {
	for (const terminals of ["pipe", "pty"] as const) {
		it(`reports each process's milestones with its pid (${terminals})`, async () => {
			const root = tempDir("buncargo-milestones-");
			const output = new RunOutput({ terminals });
			output.screenSize = () => ({ cols: 80, rows: 10 });
			const reached: { pid: number; text: string }[] = [];
			const waiters: { count: number; resolve: () => void }[] = [];
			const onMilestone = (
				_name: string,
				pid: number,
				{ text }: { text: string },
			) => {
				reached.push({ pid, text });
				for (const waiter of waiters)
					if (reached.length >= waiter.count) waiter.resolve();
			};
			const reachedCount = (count: number) => {
				const waiter = Promise.withResolvers<void>();
				if (reached.length >= count) waiter.resolve();
				waiters.push({ count, resolve: waiter.resolve });
				return waiter.promise;
			};
			// The line split across writes, colored, and a line that is no step.
			const script = `process.stdout.write("noise\\nLoaded 3 fun"); setTimeout(() => console.log("ctions: \\u001b[32ma, b, c\\u001b[0m"), 20); setInterval(() => {}, 60000);`;
			const pids = await start(
				resolveApps({
					emulator: {
						kind: "worker",
						devCommand: `bun -e ${JSON.stringify(script)}`,
						milestones: [
							{
								pattern: /Loaded \d+ functions: (.*)$/,
								text: (match) =>
									`functions loaded: ${match[1]?.split(",").length}`,
							},
						],
					},
				}),
				root,
				{},
				{ verbose: false, waitForExit: false, output, onMilestone },
			);
			await reachedCount(1);
			const firstPid = pids.emulator as number;
			expect(reached).toEqual([{ pid: firstPid, text: "functions loaded: 3" }]);

			await output.controls?.restart("emulator");
			await reachedCount(2);
			const second = reached[1];
			expect(second?.text).toBe("functions loaded: 3");
			// The replacement's, not the process it replaced.
			expect(second?.pid).not.toBe(firstPid);
			expect(second?.pid).toBe(pids.emulator as number);
		}, 20_000);
	}
});

// Admin's first page compiled its shell for 18s inside an agent's first
// browser step: `warm` requests it once the app is ready, and again after
// each restart, without holding up readiness.
describe("startDevServers warm", () => {
	it("requests each warm path once the app is ready, and again after a restart", async () => {
		const root = tempDir("buncargo-warm-");
		const [port = 0] = freePorts(1);
		const output = new RunOutput({ terminals: "pipe" });
		const steps: { pid: number; text: string }[] = [];
		let stepped = Promise.withResolvers<void>();
		const stepsSeen = async (count: number) => {
			while (steps.length < count) await stepped.promise;
		};
		const server = `Bun.serve({ hostname: "127.0.0.1", port: ${port}, fetch: (r) => new Response(new URL(r.url).pathname) }); console.log("listening");`;
		let pids: Record<string, number> = {};
		try {
			pids = await start(
				resolveApps({
					web: {
						port,
						devCommand: `bun -e ${JSON.stringify(server)}`,
						readyWhen: /listening/,
						warm: ["/login", "/missing"],
					},
				}),
				root,
				{ web: port },
				{
					verbose: false,
					waitForExit: false,
					output,
					onMilestone: (_name, pid, { text }) => {
						steps.push({ pid, text });
						stepped.resolve();
						stepped = Promise.withResolvers<void>();
					},
				},
			);
			await stepsSeen(2);
			const first = pids.web as number;
			expect(steps.map((step) => step.pid)).toEqual([first, first]);
			expect(steps[0]?.text).toMatch(/^warmed \/login in \d+\.\ds$/);
			expect(steps[1]?.text).toMatch(/^warmed \/missing in/);

			await output.controls?.restart("web");
			await stepsSeen(4);
			expect(steps[2]?.pid).toBe(pids.web as number);
			expect(steps[2]?.pid).not.toBe(first);
		} finally {
			// Stopped before its screens go.
			await stopDevServers(pids);
			output.dispose();
		}
	}, 20_000);

	it("warms an app with `warmSlot` while it holds a warm slot", async () => {
		const [port] = freePorts(1);
		const warmed = Promise.withResolvers<string>();
		// CI hands out no slots.
		await withEnv(NOT_CI, async () => {
			await start(
				resolveApps({
					web: {
						port,
						devCommand: `bun -e 'Bun.serve({ port: ${port}, fetch: () => new Response("ok") })'`,
						warm: ["/login"],
						warmSlot: true,
					},
				}),
				tempDir("buncargo-warm-slot-"),
				{ web: port },
				{
					verbose: false,
					waitForExit: false,
					onMilestone: (_name, _pid, { text }) => warmed.resolve(text),
				},
			);
			expect(await warmed.promise).toMatch(/^warmed \/login in/);
		});
		const slots = join(process.env.HOME ?? "", ".buncargo", "warm-slots");
		expect(existsSync(slots)).toBe(true);
	}, 15_000);
});

describe("clearLeftovers", () => {
	it("stops a process of this checkout on the ports and leaves anyone else's", async () => {
		const root = tempDir("buncargo-leftovers-");
		const elsewhere = tempDir("buncargo-leftovers-other-");
		const [ours = 0, theirs = 0] = freePorts(2);
		const listen = (port: number, cwd: string) =>
			Bun.spawn(
				[
					process.execPath,
					"-e",
					`Bun.serve({ port: ${port}, fetch: () => new Response("x") }); console.log("up"); setInterval(() => {}, 60000);`,
				],
				{ cwd, stdio: ["ignore", "pipe", "ignore"] },
			);
		const leftover = listen(ours, root);
		const foreign = listen(theirs, elsewhere);
		try {
			await leftover.stdout.getReader().read();
			await foreign.stdout.getReader().read();

			const freed = await clearLeftovers([ours, theirs], {
				graceMs: 2000,
				root,
				projectName: "leftovers",
				runtime: undefined,
			});

			expect(freed).toEqual([ours]);
			expect(await leftover.exited).not.toBeNull();
			expect(foreign.exitCode).toBeNull();
		} finally {
			leftover.kill("SIGKILL");
			foreign.kill("SIGKILL");
			await Promise.all([leftover.exited, foreign.exited]);
		}
	});
});

describe("stopAgain", () => {
	it("stops an app that waits a minute on its first SIGTERM in seconds", async () => {
		const root = tempDir("buncargo-stop-again-");
		const [port = 0] = freePorts(1);
		// Ready, and on SIGTERM the shutdown line, then a minute's wait that
		// only a second SIGTERM cuts short.
		await writeFile(
			join(root, "cli.js"),
			`Bun.serve({ port: ${port}, fetch: () => new Response("ok") });
console.log("All emulators ready");
let signals = 0;
process.on("SIGTERM", () => {
	if (++signals > 1) process.exit(0);
	console.log("i  emulators: Shutting down emulators.");
	setTimeout(() => process.exit(0), 60000);
});
setInterval(() => {}, 60000);
`,
		);
		const pids = await start(
			resolveApps({
				firebase: {
					port,
					readyWhen: /All emulators ready/,
					stopGraceMs: 60_000,
					stopAgain: {
						pattern: /emulators: Shutting down emulators\./,
						afterMs: 300,
					},
					devCommand: `${process.execPath} cli.js`,
				},
			}),
			root,
			{ firebase: port },
			{ verbose: false, waitForExit: false, skipContainers: true },
		);
		const started = performance.now();
		await stopDevServers(pids);
		expect(performance.now() - started).toBeLessThan(10_000);
	}, 20_000);
});

// A functions rebuild only reached the run's console: a step an integration
// reports lands on the app's row under its process, in its log and in
// buncargo's own.
describe("startDevServers integration steps", () => {
	it("records a step under the app's process, in its output and buncargo's", async () => {
		const root = tempDir("buncargo-steps-");
		const output = new RunOutput({ terminals: "pipe" });
		const lines: { app: string; text: string; level?: string }[] = [];
		output.subscribe({
			line: (line) => {
				if (line.event)
					lines.push({ app: line.app, text: line.text, level: line.level });
			},
		});
		const reached: {
			name: string;
			pid: number;
			text: string;
			failed?: true;
		}[] = [];
		let firstTools: AppReadyTools | undefined;
		const pids = await start(
			resolveApps({
				emulator: {
					kind: "worker",
					devCommand: `bun -e ${JSON.stringify('console.log("up"); setInterval(() => {}, 60000);')}`,
					readyWhen: /up/,
				},
			}),
			root,
			{},
			{
				verbose: false,
				waitForExit: false,
				output,
				onMilestone: (name, pid, milestone) =>
					reached.push({ name, pid, ...milestone }),
				onAppReady: (_name, _signal, _watch, tools) => {
					if (firstTools) return;
					firstTools = tools;
					tools.step("functions rebuild started (src/a.ts changed)");
					tools.step("functions rebuild failed: exited with 2", {
						failed: true,
					});
				},
			},
		);
		const pid = pids.emulator as number;
		expect(reached).toEqual([
			{
				name: "emulator",
				pid,
				text: "functions rebuild started (src/a.ts changed)",
			},
			{
				name: "emulator",
				pid,
				text: "functions rebuild failed: exited with 2",
				failed: true,
			},
		]);
		expect(lines).toContainEqual({
			app: "emulator",
			text: "functions rebuild started (src/a.ts changed)",
			level: undefined,
		});
		expect(lines).toContainEqual({
			app: "buncargo",
			text: "emulator: functions rebuild failed: exited with 2",
			level: "error",
		});

		// The replaced process's tools: a late step never reaches the new row.
		await output.controls?.restart("emulator");
		firstTools?.step("functions rebuilt in 9.0s (late)");
		expect(reached.map((step) => step.text)).not.toContain(
			"functions rebuilt in 9.0s (late)",
		);
		expect(await firstTools?.restart("again")).toBe(false);
	}, 20_000);
});

describe("startDevServers DAG scheduling, warm deferral and servicesReady", () => {
	it("starts a Layer-1 dependent as soon as its own startAfter dep is ready without waiting for a slow Layer-0 peer", async () => {
		const root = tempDir("buncargo-dag-");
		const slowGate = join(root, "release-slow");
		const events: string[] = [];

		const starting = start(
			resolveApps({
				slow: {
					kind: "worker",
					readyWhen: /slow ready/,
					devCommand: `bun -e ${JSON.stringify(
						`const { existsSync } = require("node:fs"); while (!existsSync(${JSON.stringify(slowGate)})) await Bun.sleep(10); console.log("slow ready"); setInterval(() => {}, 60000);`,
					)}`,
				},
				fast: {
					kind: "worker",
					readyWhen: /fast ready/,
					devCommand: `bun -e ${JSON.stringify('console.log("fast ready"); setInterval(() => {}, 60000);')}`,
				},
				child: {
					kind: "worker",
					startAfter: ["fast"],
					readyWhen: /child ready/,
					devCommand: `bun -e ${JSON.stringify('console.log("child ready"); setInterval(() => {}, 60000);')}`,
				},
			}),
			root,
			{},
			{
				verbose: false,
				waitForExit: false,
				onAppPhase: (name, life, previous) => {
					if (life.phase === "ready" && previous.phase !== "ready") {
						events.push(name);
					}
				},
			},
		);

		// `child` must become ready while `slow` is still gated.
		await until(() => events.includes("child"), LONG);
		expect(events).toEqual(["fast", "child"]);

		writeFileSync(slowGate, "go");
		await starting;
		expect(events).toEqual(["fast", "child", "slow"]);
	}, 15_000);

	it("defers warm-up until afterAppsTask settles by default, unless warmTiming is immediate", async () => {
		const root = tempDir("buncargo-warm-defer-");
		const [deferredPort, immediatePort] = freePorts(2);
		const deferredHits: string[] = [];
		const immediateHits: string[] = [];
		const seedGate = Promise.withResolvers<void>();
		const seedStarted = Promise.withResolvers<void>();
		const warmed: string[] = [];

		const serverScript = (port: number, logFile: string) =>
			`bun -e ${JSON.stringify(
				`const { appendFileSync } = require("node:fs"); Bun.serve({ hostname: "127.0.0.1", port: ${port}, fetch: (req) => { const p = new URL(req.url).pathname; if (p !== "/health") appendFileSync(${JSON.stringify(logFile)}, p + "\\n"); return new Response("ok"); } }); console.log("ready"); setInterval(() => {}, 60000);`,
			)}`;
		const deferredLog = join(root, "deferred-hits");
		const immediateLog = join(root, "immediate-hits");

		const starting = start(
			resolveApps({
				api: {
					port: deferredPort,
					readyWhen: /ready/,
					warm: ["/page"],
					devCommand: serverScript(deferredPort, deferredLog),
				},
				fast: {
					port: immediatePort,
					readyWhen: /ready/,
					warm: ["/now"],
					warmTiming: "immediate",
					devCommand: serverScript(immediatePort, immediateLog),
				},
			}),
			root,
			{ api: deferredPort, fast: immediatePort },
			{
				verbose: false,
				waitForExit: false,
				afterAppsTask: {
					label: "seed",
					apps: ["api"],
					beforeOtherApps: false,
					run: async () => {
						seedStarted.resolve();
						await seedGate.promise;
					},
				},
				onMilestone: (name, _pid, milestone) => {
					if (milestone.text.startsWith("warmed ")) warmed.push(name);
				},
			},
		);

		await seedStarted.promise;
		await until(() => warmed.includes("fast"), LONG);
		// `fast` warmed immediately while the seed is still running; `api` waited.
		if (existsSync(immediateLog)) {
			immediateHits.push(
				...readFileSync(immediateLog, "utf8").trim().split("\n"),
			);
		}
		if (existsSync(deferredLog)) {
			deferredHits.push(
				...readFileSync(deferredLog, "utf8").trim().split("\n"),
			);
		}
		expect(immediateHits).toEqual(["/now"]);
		expect(deferredHits).toEqual([]);

		seedGate.resolve();
		await starting;
		await until(() => warmed.includes("api"), LONG);
		expect(readFileSync(deferredLog, "utf8").trim()).toBe("/page");
	}, 15_000);

	it("supports per-route warm timing overrides ({ path, timing }) beside an active seed", async () => {
		const root = tempDir("buncargo-warm-per-route-");
		const [appPort] = freePorts(1);
		const seedGate = Promise.withResolvers<void>();
		const seedStarted = Promise.withResolvers<void>();
		const warmedPaths: string[] = [];
		const hitLog = join(root, "hits");

		const serverScript = `bun -e ${JSON.stringify(
			`const { appendFileSync } = require("node:fs"); Bun.serve({ hostname: "127.0.0.1", port: ${appPort}, fetch: (req) => { appendFileSync(${JSON.stringify(hitLog)}, new URL(req.url).pathname + "\\n"); return new Response("ok"); } }); console.log("ready"); setInterval(() => {}, 60000);`,
		)}`;

		const starting = start(
			resolveApps({
				web: {
					port: appPort,
					readyWhen: /ready/,
					warm: [{ path: "/login", timing: "immediate" }, "/dashboard"],
					devCommand: serverScript,
				},
			}),
			root,
			{ web: appPort },
			{
				verbose: false,
				waitForExit: false,
				afterAppsTask: {
					label: "seed",
					apps: ["web"],
					beforeOtherApps: false,
					run: async () => {
						seedStarted.resolve();
						await seedGate.promise;
					},
				},
				onMilestone: (_name, _pid, milestone) => {
					if (milestone.text.startsWith("warmed ")) {
						warmedPaths.push(milestone.text);
					}
				},
			},
		);

		await seedStarted.promise;
		await until(
			() => warmedPaths.some((line) => line.startsWith("warmed /login ")),
			LONG,
		);
		expect(readFileSync(hitLog, "utf8").trim().split("\n")).toEqual(["/login"]);

		seedGate.resolve();
		await starting;
		await until(
			() => warmedPaths.some((line) => line.startsWith("warmed /dashboard ")),
			LONG,
		);
		expect(readFileSync(hitLog, "utf8").trim().split("\n")).toEqual([
			"/login",
			"/dashboard",
		]);
	}, 15_000);

	it("starts service-free apps while servicesReady is pending, holding only apps with requiredServices", async () => {
		const root = tempDir("buncargo-services-ready-");
		const servicesGate = Promise.withResolvers<void>();
		const readyApps: string[] = [];

		const starting = start(
			resolveApps({
				emulator: {
					kind: "worker",
					readyWhen: /emu ready/,
					devCommand: `bun -e ${JSON.stringify('console.log("emu ready"); setInterval(() => {}, 60000);')}`,
				},
				api: {
					kind: "worker",
					requiredServices: ["postgres"],
					readyWhen: /api ready/,
					devCommand: `bun -e ${JSON.stringify('console.log("api ready"); setInterval(() => {}, 60000);')}`,
				},
			}),
			root,
			{},
			{
				verbose: false,
				waitForExit: false,
				servicesReady: servicesGate.promise,
				onAppPhase: (name, life, previous) => {
					if (life.phase === "ready" && previous.phase !== "ready") {
						readyApps.push(name);
					}
				},
			},
		);

		// Service-free `emulator` becomes ready while `servicesReady` is still pending.
		await until(() => readyApps.includes("emulator"), LONG);
		expect(readyApps).toEqual(["emulator"]);

		servicesGate.resolve();
		await starting;
		expect(readyApps).toEqual(["emulator", "api"]);
	}, 15_000);

	it("never waits for services an app behind a failed prerequisite would have needed", async () => {
		const [base, next] = freePorts(2);
		const spawned: string[] = [];
		const run = startServers(
			resolveApps({
				base: { port: base, devCommand: "sleep 60" },
				middle: {
					kind: "worker",
					startAfter: ["base"],
					devCommand: "sleep 60",
				},
				last: {
					port: next,
					startAfter: ["middle"],
					requiredServices: ["postgres"],
					devCommand: "sleep 60",
				},
			}),
			tempDir("buncargo-dag-blocked-"),
			{ base, last: next },
			{
				verbose: false,
				waitForExit: false,
				keepOthersOnFailure: true,
				servicesReady: new Promise(() => {}),
				waitForHealth: async () => {
					throw new Error("base is down");
				},
				onAppPhase: (name, life, previous) => {
					if (life.pid !== previous.pid) spawned.push(name);
				},
			},
		);
		await expect(run).rejects.toThrow(
			"base is down (middle starts after base)",
		);
		expect(spawned).toEqual(["base"]);
	}, 15_000);

	it("parks a failed app only once the apps waiting for services have settled too", async () => {
		const [api, web] = freePorts(2);
		const services = Promise.withResolvers<void>();
		const apiFailed = Promise.withResolvers<void>();
		const settled: string[] = [];
		const starting = start(
			resolveApps({
				api: { port: api, devCommand: "sleep 60" },
				web: {
					port: web,
					requiredServices: ["postgres"],
					devCommand: "sleep 60",
				},
			}),
			tempDir("buncargo-dag-settled-"),
			{ api, web },
			{
				verbose: false,
				waitForExit: false,
				keepOthersOnFailure: true,
				servicesReady: services.promise,
				waitForHealth: async (app) => {
					if (!("api" in app)) return;
					apiFailed.resolve();
					throw new Error("api is down");
				},
				onAppPhase: (name, life, previous) => {
					if (life.phase !== previous.phase && life.phase !== "starting")
						settled.push(`${name} ${life.phase}`);
				},
			},
		);
		await apiFailed.promise;
		await Bun.sleep(20);
		expect(settled).toEqual([]);

		services.resolve();
		await starting;
		expect(settled).toEqual(["web ready", "api down"]);
	}, 15_000);

	it("starts what comes after a non-essential app without waiting for its check", async () => {
		const [side] = freePorts(1);
		const ready: string[] = [];
		await start(
			resolveApps({
				side: { port: side, essential: false, devCommand: "sleep 60" },
				app: { kind: "worker", startAfter: ["side"], devCommand: "sleep 60" },
			}),
			tempDir("buncargo-dag-side-"),
			{ side },
			{
				verbose: false,
				waitForExit: false,
				waitForHealth: () => new Promise(() => {}),
				onAppPhase: (name, life) => {
					if (life.phase === "ready") ready.push(name);
				},
			},
		);
		expect(ready).toEqual(["app"]);
	}, 15_000);

	it("runs per-app prebuild and beforeApp inside each app's DAG node without blocking siblings", async () => {
		const root = tempDir("buncargo-prebuild-node-");
		const slowGate = Promise.withResolvers<void>();
		const readyApps: string[] = [];
		const beforeOrder: string[] = [];

		const starting = start(
			resolveApps({
				slow: {
					kind: "worker",
					readyWhen: /slow ready/,
					devCommand: `bun -e ${JSON.stringify('console.log("slow ready"); setInterval(() => {}, 60000);')}`,
				},
				fast: {
					kind: "worker",
					readyWhen: /fast ready/,
					devCommand: `bun -e ${JSON.stringify('console.log("fast ready"); setInterval(() => {}, 60000);')}`,
				},
			}),
			root,
			{},
			{
				verbose: false,
				waitForExit: false,
				beforeApp: async (name) => {
					beforeOrder.push(name);
					if (name === "slow") await slowGate.promise;
				},
				onAppPhase: (name, life, previous) => {
					if (life.phase === "ready" && previous.phase !== "ready") {
						readyApps.push(name);
					}
				},
			},
		);

		// `fast` spawns and reaches ready while `slow`'s `beforeApp` is still blocked.
		await until(() => readyApps.includes("fast"), LONG);
		expect(readyApps).toEqual(["fast"]);
		expect(beforeOrder.sort()).toEqual(["fast", "slow"]);

		slowGate.resolve();
		await starting;
		expect(readyApps).toEqual(["fast", "slow"]);
	}, 15_000);
});
