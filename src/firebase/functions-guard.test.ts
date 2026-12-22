import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { rememberNodeVersion } from "../core/node-installs";
import { createMilestoneScanner } from "../core/process/milestones";
import {
	fakeBinary,
	removeTempDir,
	useTempDirs,
	useTempHome,
	withEnv,
} from "../core/test-env.testing";
import { lookupOnPath } from "../core/tool-binary";
import { createDevEnvironment } from "../environment";
import type { ExecResult, IntegrationAppContext } from "../types";
import { emulatorTmpDir, firebase, summaryLine } from "./index";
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

const tempDir = useTempDirs();
let checkout = "";
let functionsDir = "";
let envPath = "";

beforeEach(() => {
	checkout = tempDir("buncargo-fn-guard-");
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

afterEach(() => removeTempDir(emulatorTmpDir(checkout)));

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

/** What the run hands `onAppReady`, for a test that reads neither. */
const readyTools = { step: () => {}, restart: async () => false };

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

		await integration.beforeApp?.("firebase", {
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

		await integration.beforeApp?.("firebase", {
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
		await integration.beforeApp?.("firebase", {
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

	it("wraps the Node on the app's PATH (node: \"project\"), not buncargo's own", () => {
		if (process.platform === "win32") return;
		// The chosen Node's `bin`, as `node: "project"` puts it first.
		const chosenBin = join(checkout, "nvm", "v22.23.5", "bin");
		mkdirSync(chosenBin, { recursive: true });
		fakeBinary(chosenBin, "node", 'echo "chosen $*"\n');
		const { env, integration } = setUp({});
		const appPath = [chosenBin, process.env.PATH ?? ""].join(delimiter);

		const appEnv = integration.appEnv?.({
			...appContext(env, guardEnv(4300)),
			path: appPath,
		});

		const path = appEnv?.PATH ?? "";
		expect(path.split(delimiter).slice(0, 2)).toEqual([
			shimDir(emulatorTmpDir(checkout), "guard"),
			chosenBin,
		]);
		const ran = Bun.spawnSync(["node", "--version"], {
			env: { PATH: path, FUNCTIONS_CONTROL_API: "true" },
			stdout: "pipe",
		});
		expect(ran.stdout.toString().trim()).toBe("chosen --version");
	});

	// The process that lists the functions printed `UNDICI-EHPA` on every
	// load: it gets none of the app's `NODE_OPTIONS`.
	it("turns the UNDICI-EHPA warning off in the process that lists the functions, for a Node known to take the flag", () => {
		if (process.platform === "win32") return;
		const chosenBin = join(checkout, "nvm", "v22.23.6", "bin");
		mkdirSync(chosenBin, { recursive: true });
		// No `#!`, as Node itself: the shim's `exec` runs it with `sh` all the same.
		writeFileSync(join(chosenBin, "node"), 'echo "options=$NODE_OPTIONS"\n', {
			mode: 0o755,
		});
		const { env, integration } = setUp({});
		const appPath = [chosenBin, process.env.PATH ?? ""].join(delimiter);
		const options = (known: boolean, nodeOptions?: string) => {
			if (known) rememberNodeVersion(join(chosenBin, "node"), "22.23.6");
			const appEnv = integration.appEnv?.({
				...appContext(env, guardEnv(4300)),
				path: appPath,
			});
			return Bun.spawnSync(["node"], {
				env: {
					PATH: appEnv?.PATH ?? "",
					FUNCTIONS_CONTROL_API: "true",
					...(nodeOptions === undefined ? {} : { NODE_OPTIONS: nodeOptions }),
				},
				stdout: "pipe",
			})
				.stdout.toString()
				.trim();
		};

		// A Node of unknown version may not take it: left alone.
		expect(options(false)).toBe("options=");
		expect(options(true)).toBe("options=--disable-warning=UNDICI-EHPA");
		expect(options(true, "--max-old-space-size=900")).toBe(
			"options=--max-old-space-size=900 --disable-warning=UNDICI-EHPA",
		);
		expect(options(true, "--disable-warning=UNDICI-EHPA")).toBe(
			"options=--disable-warning=UNDICI-EHPA",
		);
	});

	it("runs the CLI's firebase-functions version check offline, and only behind the guard", () => {
		if (process.platform === "win32") return;
		// A stand-in for the real npm, first on PATH, that tells what it got.
		const fakeBin = join(checkout, "fake-bin");
		mkdirSync(fakeBin);
		fakeBinary(fakeBin, "npm", 'echo "$* offline=$npm_config_offline"\n');
		withEnv({ PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ""}` }, () => {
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
		});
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
		await integration.beforeApp?.("firebase", {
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

		await integration.beforeApp?.("firebase", {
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

		const starting = integration.beforeApp?.("firebase", {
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

		await integration.beforeApp?.("firebase", {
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
		await integration.beforeApp?.("firebase", {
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
				...readyTools,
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
		await integration.beforeApp?.("firebase", {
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
				restart: readyTools.restart,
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

	/** Make the suite ready under `exec` and edit the source until a rebuild settled. */
	async function firstRebuild(
		{ integration, env }: ReturnType<typeof setUp>,
		exec: (cmd: string | readonly string[]) => Promise<ExecResult>,
	) {
		await integration.beforeApp?.("firebase", {
			root: checkout,
			selectedApps: ["firebase"],
			ports: env.ports,
			exec,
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
				restart: readyTools.restart,
				step: log.step,
			});
			await editUntil(log, rebuilt(log));
			return log;
		} finally {
			warn.mockRestore();
			running.abort();
		}
	}

	const watched = {
		functionsBuild: {
			command: "build",
			watch: { paths: ["src"], command: "rebuild", debounceMs: 10 },
		},
	};

	// The stamp was taken once the build had ended, edits made meanwhile included.
	it("builds again at the next start after an edit the last rebuild did not read", async () => {
		const build = emptyingBuild([]);
		let rebuilds = 0;
		await firstRebuild(setUp(watched), async (cmd) => {
			if (cmd !== "rebuild") return build(cmd);
			rebuilds++;
			// Saved while the first rebuild runs; the one it queues fails.
			writeFileSync(join(checkout, "src", "late.ts"), "export const x = (;");
			return rebuilds === 1 ? build(cmd) : { ...ok, exitCode: 1 };
		});

		const builds: string[] = [];
		const next = setUp(watched);
		await next.integration.beforeApp?.("firebase", {
			root: checkout,
			selectedApps: ["firebase"],
			ports: next.env.ports,
			exec: emptyingBuild(builds),
		} as never);
		expect(builds).toEqual(["build"]);
	});

	// It escaped as an unhandled rejection, on which `dev` exits.
	it("reports a .env it could not write after a rebuild as a failed step", async () => {
		const withEnvFile = setUp({
			...watched,
			functionsEnv: { values: { A: "1" } },
		});
		const log = await firstRebuild(withEnvFile, async (cmd) => {
			if (cmd !== "rebuild") return ok;
			rmSync(functionsDir, { recursive: true, force: true });
			writeFileSync(functionsDir, "a file where the folder was");
			return ok;
		});
		expect(log.steps[1]).toMatchObject({
			text: expect.stringContaining("functions rebuild failed (src/index.ts"),
			failed: true,
		});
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
		await integration.beforeApp?.("firebase", {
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
				restart: readyTools.restart,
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

	/**
	 * A checkout whose source has a hidden folder inside the project, which
	 * no link helps, made ready with `restart` as given; resolves once the
	 * first rebuild settled.
	 */
	// What a restart callback gets to play the new process.
	type Respawn = (reason: string) => Promise<void>;

	async function unreloadable(
		restart: (reason: string, respawn: Respawn) => Promise<boolean>,
	) {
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
		const log = stepLog();
		const running = new AbortController();
		const settled = { returned: false };
		try {
			await integration.beforeApp?.("firebase", {
				root: checkout,
				selectedApps: ["firebase"],
				ports: env.ports,
				exec: async () => ok,
			} as never);
			await integration.onAppReady?.({
				...appContext(env, undefined),
				ports: env.ports,
				urls: env.urls,
				loopbackUrls: env.loopbackUrls,
				signal: running.signal,
				step: log.step,
				restart: async (reason) => {
					// The new process: its first load, then its own `onAppReady`.
					const respawn: Respawn = async () => {
						const scanner = createMilestoneScanner(
							env.apps.firebase?.milestones ?? [],
						);
						scanner.push(
							'i  functions: Watching "/x" for Cloud Functions...\n✔  functions: Loaded functions definitions from source: a, b.\n',
						);
						await integration.onAppReady?.({
							...appContext(env, undefined),
							ports: env.ports,
							urls: env.urls,
							loopbackUrls: env.loopbackUrls,
							signal: running.signal,
							step: log.step,
							restart: async () => false,
						});
					};
					const replaced = await restart(reason, respawn);
					settled.returned = true;
					return replaced;
				},
			});
			const warned = warn.mock.calls.map((call) => String(call[0]));
			// Done once the restart returned, or its failure was reported.
			const reportedFailure = () =>
				log.steps.some((step) => step.text.startsWith("firebase restart"));
			await editUntil(log, () => settled.returned || reportedFailure());
			return { warned, log };
		} finally {
			warn.mockRestore();
			running.abort();
		}
	}

	it("restarts the suite after a rebuild its watcher cannot see, and says so once ready", async () => {
		const restarts: string[] = [];
		const { warned } = await unreloadable(async (reason) => {
			restarts.push(reason);
			return true;
		});
		expect(warned[0]).toContain(
			'functions.source ".out/functions" has a folder starting with a dot',
		);
		expect(warned[0]).toContain(
			"buncargo restarts the emulators after each functionsBuild.watch rebuild",
		);
		expect(restarts).toEqual([
			"functions rebuilt; its watcher cannot see this checkout",
		]);
	});

	// `wait --step="functions reloaded"` timed out here: no reload step came.
	it("reports the restarted suite's first load as the reload", async () => {
		const { log } = await unreloadable(async (_reason, respawn) => {
			await respawn("restarted");
			return true;
		});
		expect(log.steps.map((step) => step.text)).toContainEqual(
			expect.stringMatching(
				/^functions reloaded: 2 \(src\/.+ changed; the suite restarted\)$/,
			),
		);
	});

	it("reports a restart that failed as a failed step, without ending the run", async () => {
		const { log } = await unreloadable(async () => {
			throw new Error("port 5001 is still held");
		});
		expect(log.steps.at(-1)).toEqual({
			text: "firebase restart after the rebuild failed: port 5001 is still held",
			failed: true,
		});
	});
});

// Nx ends a failed build on a hint; the step named it instead of the error.
it("names the error a failed build printed, not its closing hint", () => {
	expect(
		summaryLine([
			'✘ [ERROR] Unexpected ";"',
			"\u001b[31m NX \u001b[39m Build failed with 1 error:",
			'apps/functions/src/index.ts:166:22: ERROR: Unexpected ";"',
			"Pass --verbose to see the stacktrace.",
			"",
			"Hint: run the command with --verbose for more details.",
		]),
	).toBe('apps/functions/src/index.ts:166:22: ERROR: Unexpected ";"');
	expect(summaryLine(["compiling", "exit 1", ""])).toBe("exit 1");
});
