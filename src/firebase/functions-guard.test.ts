import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { useTempHome } from "../core/test-env.testing";
import { lookupOnPath } from "../core/tool-binary";
import { createDevEnvironment } from "../environment";
import type { ExecResult, IntegrationAppContext } from "../types";
import { emulatorTmpDir, firebase } from "./index";
import { shimDir } from "./path-shims";

useTempHome("all");

/** What the run gives a guarded `firebase` app, with the proxy on `port`. */
function guardEnv(port: number): Record<string, string> {
	const url = `http://127.0.0.1:${port}`;
	const noProxy = "localhost,127.0.0.1,::1,.localhost";
	return {
		HTTP_PROXY: url,
		HTTPS_PROXY: url,
		http_proxy: url,
		https_proxy: url,
		grpc_proxy: url,
		NO_PROXY: noProxy,
		no_proxy: noProxy,
		NODE_USE_ENV_PROXY: "1",
		npm_config_update_notifier: "false",
		NO_UPDATE_NOTIFIER: "1",
	};
}

const ok: ExecResult = { exitCode: 0, stdout: "", stderr: "" };

let checkout = "";
let functionsDir = "";
let envPath = "";

beforeEach(() => {
	checkout = mkdtempSync(join(tmpdir(), "buncargo-fn-guard-"));
	functionsDir = join(checkout, "dist", "functions");
	envPath = join(functionsDir, ".env");
	mkdirSync(functionsDir, { recursive: true });
	mkdirSync(join(checkout, "src"), { recursive: true });
	writeFileSync(join(checkout, "package.json"), "{}");
	writeFileSync(
		join(checkout, "firebase.json"),
		JSON.stringify({
			functions: { source: "dist/functions" },
			emulators: { functions: { port: 5001 }, ui: { enabled: false } },
		}),
	);
});

afterEach(() => {
	rmSync(emulatorTmpDir(checkout), { recursive: true, force: true });
	rmSync(checkout, { recursive: true, force: true });
});

/** A build that empties its output folder, as `nx build` does. */
function emptyingBuild(log: string[]) {
	return async (cmd: string | readonly string[]): Promise<ExecResult> => {
		log.push(typeof cmd === "string" ? cmd : cmd.join(" "));
		rmSync(functionsDir, { recursive: true, force: true });
		mkdirSync(functionsDir, { recursive: true });
		writeFileSync(join(functionsDir, "index.js"), "");
		return ok;
	};
}

function setUp(options: Parameters<typeof firebase>[0]) {
	const integration = firebase({ projectId: "demo-guard", ...options });
	const env = createDevEnvironment(
		{ projectPrefix: "fnguard", services: {}, integrations: [integration] },
		{ root: checkout },
	);
	return { integration, env };
}

function appContext(
	env: ReturnType<typeof setUp>["env"],
	egressEnv: Record<string, string> | undefined,
): IntegrationAppContext {
	return {
		name: "firebase",
		config: env.apps.firebase as IntegrationAppContext["config"],
		root: checkout,
		workspaceId: "test",
		...(egressEnv ? { egressEnv } : {}),
	};
}

describe("firebase functions behind the egress guard", () => {
	it("writes the proxy into the functions' .env, uppercase keys only, over the config's own values", async () => {
		const { integration, env } = setUp({
			functionsEnv: {
				values: { HTTP_PROXY: "http://elsewhere", API_URL: "https://api" },
				exclude: ["NO_PROXY"],
			},
		});

		await integration.hooks?.beforeServers?.({
			root: checkout,
			selectedApps: ["firebase"],
			ports: env.ports,
			egressEnv: (app: string) =>
				app === "firebase" ? guardEnv(4100) : undefined,
		} as never);

		const content = readFileSync(envPath, "utf8");
		expect(content).toContain("HTTP_PROXY='http://127.0.0.1:4100'");
		expect(content).toContain("HTTPS_PROXY='http://127.0.0.1:4100'");
		expect(content).toContain("NO_PROXY='localhost,127.0.0.1,::1,.localhost'");
		expect(content).toContain("NODE_USE_ENV_PROXY='1'");
		expect(content).toContain("API_URL='https://api'");
		expect(content).not.toContain("http://elsewhere");
		// firebase-tools refuses a `.env` with a lowercase key.
		expect(content).not.toMatch(/^[a-z_]+=/m);
	});

	it("writes no proxy when the guard does not cover the firebase app", async () => {
		const { integration, env } = setUp({
			functionsEnv: { values: { A: "1" } },
		});

		await integration.hooks?.beforeServers?.({
			root: checkout,
			selectedApps: ["firebase"],
			ports: env.ports,
			egressEnv: () => undefined,
		} as never);

		expect(readFileSync(envPath, "utf8")).not.toContain("PROXY");
	});

	it("rewrites the .env when a respawn finds the proxy moved, and only then", async () => {
		const { integration, env } = setUp({
			functionsEnv: { values: { A: "1" } },
		});
		await integration.hooks?.beforeServers?.({
			root: checkout,
			selectedApps: ["firebase"],
			ports: env.ports,
			egressEnv: () => guardEnv(4100),
		} as never);

		writeFileSync(envPath, `${readFileSync(envPath, "utf8")}# untouched\n`);
		integration.appEnv?.(appContext(env, guardEnv(4100)));
		expect(readFileSync(envPath, "utf8")).toContain("# untouched");

		integration.appEnv?.(appContext(env, guardEnv(4200)));
		const content = readFileSync(envPath, "utf8");
		expect(content).toContain("HTTP_PROXY='http://127.0.0.1:4200'");
		expect(content).not.toContain("4100");
		expect(content).toContain("A='1'");
	});

	it("puts a node on the firebase app's PATH that starts with the guard's variables", async () => {
		const realNode = lookupOnPath("node");
		if (!realNode || process.platform === "win32") return;
		const { env, integration } = setUp({});

		const appEnv = integration.appEnv?.(appContext(env, guardEnv(4300)));
		expect(appEnv?.PATH?.split(delimiter)[0]).toBe(
			shimDir(emulatorTmpDir(checkout), "guard"),
		);

		const proxyOf = (env: Record<string, string>) =>
			Bun.spawnSync(
				[
					"node",
					"-e",
					"console.log([process.env.HTTPS_PROXY, process.env.grpc_proxy, process.env.NODE_USE_ENV_PROXY].join(' '))",
				],
				{ env, stdout: "pipe", stderr: "pipe" },
			)
				.stdout.toString()
				.trim();
		const path = appEnv?.PATH ?? "";

		// What firebase-tools gives the process that lists the functions:
		// nothing of the emulator's environment but HOME and PATH, and its mark.
		expect(
			proxyOf({ HOME: checkout, PATH: path, FUNCTIONS_CONTROL_API: "true" }),
		).toBe("http://127.0.0.1:4300 http://127.0.0.1:4300 1");
		// Any other Node on that PATH (a task that opted out of the guard) is left alone.
		expect(proxyOf({ HOME: checkout, PATH: path })).toBe("");

		// Without a guard, the firebase app keeps its PATH.
		expect(integration.appEnv?.(appContext(env, undefined))?.PATH).toBe(
			undefined,
		);
	});

	it("runs the CLI's firebase-functions version check offline, and only behind the guard", () => {
		if (process.platform === "win32") return;
		// A stand-in for the real npm, first on PATH, that tells what it got.
		const fakeBin = join(checkout, "fake-bin");
		mkdirSync(fakeBin);
		writeFileSync(
			join(fakeBin, "npm"),
			'#!/bin/sh\necho "$* offline=$npm_config_offline"\n',
			{ mode: 0o755 },
		);
		const prevPath = process.env.PATH;
		process.env.PATH = `${fakeBin}${delimiter}${prevPath ?? ""}`;
		try {
			const { env, integration } = setUp({});
			const appEnv = integration.appEnv?.(appContext(env, guardEnv(4300)));
			const npm = (args: string[], extra: Record<string, string>) =>
				Bun.spawnSync(["npm", ...args], {
					env: { PATH: appEnv?.PATH ?? "", ...extra },
					stdout: "pipe",
				})
					.stdout.toString()
					.trim();
			const guarded = { HTTPS_PROXY: "http://127.0.0.1:4300" };

			// What firebase-tools runs on every load of the functions.
			expect(npm(["show", "firebase-functions", "--json=true"], guarded)).toBe(
				"show firebase-functions --json=true offline=true",
			);
			// Any other npm command, an npx download's included, still asks the
			// registry, so the guard names the host when it blocks it.
			expect(npm(["exec", "cowsay"], guarded)).toBe("exec cowsay offline=");
			// A task that borrows the app's env with `egressGuard: false`.
			expect(npm(["show", "firebase-functions"], {})).toBe(
				"show firebase-functions offline=",
			);
		} finally {
			process.env.PATH = prevPath;
		}
	});

	it("keeps the guard's shims off the PATH of a process the guard does not cover, without removing them", () => {
		if (!lookupOnPath("node") || !lookupOnPath("java")) return;
		if (process.platform === "win32") return;
		const tmpDir = emulatorTmpDir(checkout);
		const guarded = setUp({ javaHeap: "1g" });
		const guardedPath =
			guarded.integration.appEnv?.(appContext(guarded.env, guardEnv(4300)))
				?.PATH ?? "";
		expect(guardedPath.split(delimiter).slice(0, 2)).toEqual([
			shimDir(tmpDir, "guard"),
			shimDir(tmpDir, "jvm"),
		]);

		// `buncargo run` of a task that borrows the app's env with
		// `egressGuard: false`, beside the run that is still up.
		const { env, integration } = setUp({ javaHeap: "1g" });
		const path = integration.appEnv?.(appContext(env, undefined))?.PATH ?? "";
		expect(path.split(delimiter)[0]).toBe(shimDir(tmpDir, "jvm"));
		expect(path).not.toContain(shimDir(tmpDir, "guard"));
		expect(existsSync(join(shimDir(tmpDir, "guard"), "node"))).toBe(true);
	});

	it("leaves the proxy out of a .env kept after the run, whose proxy is gone", async () => {
		const { integration, env } = setUp({
			functionsEnv: { values: { A: "1" }, keepOnExit: true },
		});
		await integration.hooks?.beforeServers?.({
			root: checkout,
			selectedApps: ["firebase"],
			ports: env.ports,
			egressEnv: () => guardEnv(4100),
		} as never);
		expect(readFileSync(envPath, "utf8")).toContain("HTTP_PROXY");

		await integration.hooks?.afterServersStop?.({ root: checkout } as never);
		const kept = readFileSync(envPath, "utf8");
		expect(kept).toContain("A='1'");
		expect(kept).not.toContain("PROXY");
	});

	it("sets METADATA_SERVER_DETECTION=none wherever it isolates credentials", () => {
		const { env } = setUp({});
		expect(env.buildAppEnvVars("firebase")).toMatchObject({
			METADATA_SERVER_DETECTION: "none",
		});
		const { env: real } = setUp({ projectId: "real-project" });
		expect(real.buildAppEnvVars("firebase")).not.toHaveProperty(
			"METADATA_SERVER_DETECTION",
		);
	});
});

describe("functionsBuild", () => {
	it("builds before the .env is written, so a build that empties the folder keeps it", async () => {
		const builds: string[] = [];
		const { integration, env } = setUp({
			functionsBuild: { command: "pnpm exec nx build functions" },
			functionsEnv: { values: { A: "1" } },
		});

		await integration.hooks?.beforeServers?.({
			root: checkout,
			selectedApps: ["firebase"],
			ports: env.ports,
			exec: emptyingBuild(builds),
		} as never);

		expect(builds).toEqual(["pnpm exec nx build functions"]);
		expect(readFileSync(envPath, "utf8")).toContain("A='1'");
		expect(existsSync(join(functionsDir, "index.js"))).toBe(true);
	});

	it("stops the start with the build's output when it fails", async () => {
		const { integration, env } = setUp({
			functionsBuild: { command: ["nx", "build", "functions"] },
		});

		const starting = integration.hooks?.beforeServers?.({
			root: checkout,
			selectedApps: ["firebase"],
			ports: env.ports,
			exec: async () => ({
				exitCode: 2,
				stdout: "compiling",
				stderr: "error TS2304: Cannot find name 'x'",
			}),
		} as never);

		await expect(starting).rejects.toThrow(
			/`nx build functions`\) exited with 2[\s\S]*error TS2304/,
		);
	});

	it("does not build when the run starts no Functions emulator", async () => {
		const builds: string[] = [];
		const { integration, env } = setUp({
			emulators: ["firestore"],
			functionsBuild: { command: "build" },
		});

		await integration.hooks?.beforeServers?.({
			root: checkout,
			selectedApps: ["firebase"],
			ports: env.ports,
			exec: emptyingBuild(builds),
		} as never);

		expect(builds).toEqual([]);
	});

	it("does not watch under dev --no-watch", async () => {
		const builds: string[] = [];
		const { integration, env } = setUp({
			functionsBuild: { command: "build", watch: { paths: ["src"] } },
		});
		await integration.hooks?.beforeServers?.({
			root: checkout,
			selectedApps: ["firebase"],
			ports: env.ports,
			exec: emptyingBuild(builds),
		} as never);

		const running = new AbortController();
		try {
			await integration.onAppReady?.({
				...appContext(env, undefined),
				ports: env.ports,
				urls: env.urls,
				loopbackUrls: env.loopbackUrls,
				signal: running.signal,
				watch: false,
			});
			// No watcher: the path is free to go, and nothing follows it.
			rmSync(join(checkout, "src"), { recursive: true, force: true });
			expect(builds).toEqual(["build"]);
		} finally {
			running.abort();
		}
	});

	/** The steps a watch reports, and a promise for the next one. */
	function stepLog() {
		const steps: { text: string; failed: boolean }[] = [];
		let next = Promise.withResolvers<void>();
		return {
			steps,
			texts: () => steps.map((step) => step.text),
			step: (text: string, options?: { failed?: boolean }) => {
				steps.push({ text, failed: options?.failed === true });
				next.resolve();
				next = Promise.withResolvers<void>();
			},
			next: () => next.promise,
		};
	}

	/**
	 * Edit `src/index.ts` until `reached`. macOS attaches a recursive watch
	 * (one FSEvents stream) after `watch()` returns, and drops a write made
	 * before it is attached: CI saw no rebuild at all within 5 s. So the edit
	 * is made again every 200 ms until the watcher answers, rather than once.
	 */
	async function editUntil(
		log: ReturnType<typeof stepLog>,
		reached: () => boolean,
	): Promise<void> {
		const deadline = Date.now() + 4000;
		for (let edit = 0; !reached(); edit++) {
			if (Date.now() > deadline) {
				throw new Error(`No rebuild after ${edit} edits: ${log.texts()}`);
			}
			writeFileSync(
				join(checkout, "src", "index.ts"),
				`export const edit = ${edit};`,
			);
			await Promise.race([log.next(), Bun.sleep(200)]);
		}
	}

	const rebuilt = (log: ReturnType<typeof stepLog>) => () =>
		log.steps.some(
			(step) => step.failed || step.text.startsWith("functions rebuilt"),
		);

	it("rebuilds on change while the emulator runs, then writes the .env again", async () => {
		const builds: string[] = [];
		const { integration, env } = setUp({
			functionsBuild: {
				command: "build",
				watch: { paths: ["src"], command: "rebuild", debounceMs: 10 },
			},
			functionsEnv: { values: { A: "1" } },
		});
		await integration.hooks?.beforeServers?.({
			root: checkout,
			selectedApps: ["firebase"],
			ports: env.ports,
			exec: emptyingBuild(builds),
		} as never);

		const log = stepLog();
		const running = new AbortController();
		try {
			await integration.onAppReady?.({
				...appContext(env, undefined),
				ports: env.ports,
				urls: env.urls,
				loopbackUrls: env.loopbackUrls,
				signal: running.signal,
				step: log.step,
			});
			await editUntil(log, rebuilt(log));

			expect(builds[0]).toBe("build");
			expect(builds.slice(1)).toContain("rebuild");
			expect(log.texts()[0]).toBe(
				"functions rebuild started (src/index.ts changed)",
			);
			expect(log.texts()[1]).toMatch(
				/^functions rebuilt in \d+\.\ds \(src\/index\.ts changed\)$/,
			);
			// Written before the step that says the rebuild is done.
			expect(readFileSync(envPath, "utf8")).toContain("A='1'");
		} finally {
			running.abort();
		}
	});

	it("reports a failed rebuild as a failed step, with how it failed", async () => {
		const { integration, env } = setUp({
			functionsBuild: {
				command: "build",
				watch: { paths: ["src"], command: "rebuild", debounceMs: 10 },
			},
		});
		const failing = async (cmd: string | readonly string[]) =>
			cmd === "rebuild"
				? {
						exitCode: 2,
						stdout: "compiling",
						stderr: "error TS2304: Cannot find name 'x'",
					}
				: ok;
		await integration.hooks?.beforeServers?.({
			root: checkout,
			selectedApps: ["firebase"],
			ports: env.ports,
			exec: failing,
		} as never);

		const log = stepLog();
		const running = new AbortController();
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			await integration.onAppReady?.({
				...appContext(env, undefined),
				ports: env.ports,
				urls: env.urls,
				loopbackUrls: env.loopbackUrls,
				signal: running.signal,
				step: log.step,
			});
			await editUntil(log, rebuilt(log));

			expect(log.steps[1]).toEqual({
				text: "functions rebuild failed (src/index.ts changed): exited with 2: error TS2304: Cannot find name 'x'",
				failed: true,
			});
			// The output's tail still goes to the run's output.
			expect(String(warn.mock.calls[0]?.[0])).toContain("compiling");
		} finally {
			warn.mockRestore();
			running.abort();
		}
	});

	it("restarts the suite after a rebuild its watcher cannot see, and says so at start", async () => {
		// A source with a hidden folder inside the project: no link helps.
		writeFileSync(
			join(checkout, "firebase.json"),
			JSON.stringify({
				functions: { source: ".out/functions" },
				emulators: { functions: { port: 5001 }, ui: { enabled: false } },
			}),
		);
		const { integration, env } = setUp({
			functionsBuild: {
				command: "build",
				watch: { paths: ["src"], debounceMs: 10 },
			},
		});
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		const restarts: string[] = [];
		const log = stepLog();
		const running = new AbortController();
		try {
			await integration.hooks?.beforeServers?.({
				root: checkout,
				selectedApps: ["firebase"],
				ports: env.ports,
				exec: async () => ok,
			} as never);
			expect(String(warn.mock.calls[0]?.[0])).toContain(
				'functions.source ".out/functions" has a folder starting with a dot',
			);
			expect(String(warn.mock.calls[0]?.[0])).toContain(
				"buncargo restarts the emulators after each functionsBuild.watch rebuild",
			);

			await integration.onAppReady?.({
				...appContext(env, undefined),
				ports: env.ports,
				urls: env.urls,
				loopbackUrls: env.loopbackUrls,
				signal: running.signal,
				step: log.step,
				restart: async (reason) => {
					restarts.push(reason);
					return true;
				},
			});
			await editUntil(log, () => restarts.length > 0);
			expect(restarts[0]).toBe(
				"functions rebuilt; its watcher cannot see this checkout",
			);
		} finally {
			warn.mockRestore();
			running.abort();
		}
	});
});
