import { describe, expect, it } from "bun:test";
import {
	closeSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { detachedLogPath, detachedReportPath } from "../core/process/app-logs";
import type { RunEntry } from "../core/run-registry";
import {
	envWith,
	freePorts,
	useEnv,
	useTempDirs,
	useTempHome,
} from "../core/test-env.testing";
import { standInForWatchdog } from "../core/watchdog.testing";
import { CLI, spawnCli } from "./cli.testing";
import { WAIT_EXIT } from "./commands/wait";
import {
	type DetachedReport,
	detachedArgv,
	readDetachedReport,
	runDetached,
	settledRun,
	unreportedApps,
} from "./dev-detach";
import type { DetachedResultJson } from "./json-documents";

const tempDir = useTempDirs();

const CORE = join(import.meta.dir, "..", "core");
/** What a stand-in run's script reports and publishes itself with. */
const RUN_IMPORTS = `import { recordDetachedReport } from ${JSON.stringify(join(import.meta.dir, "dev-detach.ts"))};
import { patchRun, publishRun } from ${JSON.stringify(join(CORE, "run-registry.ts"))};
import { ownRunEntry } from ${JSON.stringify(join(CORE, "run-registry.testing.ts"))};`;

const READY_API = {
	name: "api",
	port: 3000,
	url: "",
	loopbackUrl: "",
	openUrl: "http://localhost:3000",
	status: "ready",
};

/**
 * The script of a stand-in run: it logs JSON of its own, reports `report`,
 * publishes `run`, runs `afterwards` (which has `report` and `patch` to change
 * what it said), and waits to be stopped.
 */
const standIn =
	(options: {
		report?: Partial<DetachedReport>;
		run?: Record<string, unknown>;
		afterwards?: string;
	}) =>
	(root: string) => `${RUN_IMPORTS}
const root = ${JSON.stringify(root)};
const report = (fields) => recordDetachedReport(root, fields);
const patch = (fields) => patchRun("stand-in", fields);
for (let line = 0; line < 200; line++) console.log(JSON.stringify({ line, from: "run" }));
report(${JSON.stringify({ expectApps: true, ...options.report })});
const run = ${JSON.stringify({ apps: [READY_API], ...options.run })};
await publishRun({
	...ownRunEntry({ sessionId: "stand-in", projectPrefix: "stub", projectName: "stub-run", root }),
	...run,
	apps: run.apps.map((app) => ({ pid: process.pid, ...app })),
});
${options.afterwards ?? ""}
setTimeout(() => {}, 30_000);
`;

/** Stop the stand-in run `dev --detach` left behind, by the pid it printed. */
function stopPrinted(stdout: string): void {
	const pid = Number(/pid (\d+)/.exec(stdout)?.[1]);
	if (pid) process.kill(pid, "SIGTERM");
}

describe("detachedArgv", () => {
	it("re-runs the same invocation without --detach", () => {
		expect(
			detachedArgv(
				["bun", "/x/bin.js", "dev", "--detach", "--apps=api"],
				"/bin/bun",
			),
		).toEqual(["/bin/bun", "/x/bin.js", "dev", "--apps=api"]);
	});

	it("leaves --keep out too: the run reads it from its environment", () => {
		expect(
			detachedArgv(
				["bun", "/x/bin.js", "dev", "--detach", "--keep"],
				"/bin/bun",
			),
		).toEqual(["/bin/bun", "/x/bin.js", "dev"]);
	});

	it("passes the attached app's args after -- through untouched", () => {
		expect(
			detachedArgv(
				["bun", "/x/bin.js", "dev", "--detach", "--", "--detach"],
				"/bin/bun",
			),
		).toEqual(["/bin/bun", "/x/bin.js", "dev", "--", "--detach"]);
	});
});

describe("settledRun", () => {
	const run = (apps: RunEntry["apps"], services: RunEntry["services"] = []) =>
		({ apps, services }) as RunEntry;

	it("waits for every app, and is not fooled by the claim's empty list", () => {
		expect(settledRun(run([]), true)).toBe(false);
		expect(
			settledRun(
				run([
					{ name: "api", status: "ready" },
					{ name: "web", status: "starting" },
				]),
				true,
			),
		).toBe(false);
		expect(
			settledRun(
				run([
					{ name: "api", status: "ready" },
					{ name: "web", status: "failed" },
				]),
				true,
			),
		).toBe(true);
	});

	it("settles a config without apps once its services are ready", () => {
		expect(
			settledRun(run([], [{ name: "postgres", status: "starting" }]), false),
		).toBe(false);
		expect(
			settledRun(run([], [{ name: "postgres", status: "ready" }]), false),
		).toBe(true);
	});
});

describe("runDetached", () => {
	useTempHome();
	useEnv({ BUNCARGO_SYSTEMD_SCOPE: "0" });

	/**
	 * `runDetached` over a stand-in for the re-run `dev`: a script that prints
	 * and exits. HOME and the systemd scope are the test's own, so it reads an
	 * empty registry and starts no scope on the machine.
	 */
	async function detach(
		script: string,
		options: {
			before?: (root: string) => void;
			after?: (root: string) => void;
			timeoutMs?: number;
			/** `dev --detach` again in the same checkout, once the first returned. */
			again?: string;
		} = {},
	) {
		const root = tempDir("buncargo-detach-");
		options.before?.(root);
		const printed: string[] = [];
		const realLog = console.log;
		const realError = console.error;
		console.log = (...parts: unknown[]) => printed.push(parts.join(" "));
		console.error = (...parts: unknown[]) => printed.push(parts.join(" "));
		try {
			let code = 0;
			for (const [index, body] of [script, options.again].entries()) {
				if (body === undefined) continue;
				const runScript = join(root, `run-${index}.ts`);
				writeFileSync(runScript, body);
				code = await runDetached({
					root,
					keep: false,
					json: false,
					argv: ["bun", runScript],
					timeoutMs: options.timeoutMs ?? 10_000,
				});
			}
			options.after?.(root);
			return { code, printed: Bun.stripANSI(printed.join("\n")) };
		} finally {
			console.log = realLog;
			console.error = realError;
		}
	}

	// As attached `dev` does when every selected app already runs elsewhere.
	it("exits 0 with the run's own words when it had nothing to start", async () => {
		const { code, printed } = await detach(
			'console.log("Selected apps are already running. Nothing to start.");',
		);
		expect(code).toBe(0);
		expect(printed).toContain("Nothing to start.");
	});

	it("leaves the log and report of a run still going alone", async () => {
		const logs = (root: string) => join(root, ".buncargo", "logs");
		const files: Record<string, string> = {};
		await detach('console.log("the second run");', {
			again: 'console.log("the third run");',
			before: (root) => {
				mkdirSync(logs(root), { recursive: true });
				writeFileSync(
					detachedLogPath(root, process.pid),
					"the first run's output\n",
				);
				writeFileSync(
					join(logs(root), `detached-report-${process.pid}.json`),
					'{"setupHints":[],"failures":[]}',
				);
			},
			after: (root) => {
				for (const name of readdirSync(logs(root))) {
					files[name] = readFileSync(join(logs(root), name), "utf8");
				}
			},
		});
		expect(files[`detached-${process.pid}.log`]).toBe(
			"the first run's output\n",
		);
		expect(files[`detached-report-${process.pid}.json`]).toContain("failures");
		const runLogs = Object.entries(files).filter(([name]) =>
			/^detached-\d+\.log$/.test(name),
		);
		expect(runLogs.map(([, text]) => text).sort()).toEqual([
			"the first run's output\n",
			"the second run\n",
			"the third run\n",
		]);
		// The one path to name: the newest run's log.
		expect(files["detached.log"]).toBe("the third run\n");
	});

	// Agents tell "still starting" from "failed" by the code, as with `wait`.
	it("exits 2 when the apps are still starting at the timeout", async () => {
		const { code, printed } = await detach("setTimeout(() => {}, 30_000);", {
			timeoutMs: 300,
		});
		// By the pid it printed, never by a pattern.
		const pid = Number(/the run keeps going \(pid (\d+)\)/.exec(printed)?.[1]);
		if (pid) process.kill(pid, "SIGTERM");
		expect(code).toBe(2);
	});
});

describe("unreportedApps", () => {
	it("names the down apps the report does not explain yet", () => {
		const down = [
			{ name: "api", status: "stopped" },
			{ name: "web", status: "failed" },
		] as RunEntry["apps"];
		expect(
			unreportedApps(down, {
				setupHints: [],
				hostsWarnings: [],
				failures: [{ cause: "", step: "web", output: [], hints: [], next: [] }],
			}),
		).toEqual(["api"]);
		expect(unreportedApps(down, undefined)).toEqual(["api", "web"]);
	});
});

/** A test that spawns a detached run takes 5 to 6 s on a busy macOS runner. */
const SPAWNS_MS = 20_000;

/**
 * `runDetached` in a process of its own over a stand-in run script: failures
 * are written past Bun's stderr buffer, which no console patch here sees.
 */
async function detachInProcess(
	script: (root: string) => string,
	options: {
		json?: boolean;
		timing?: "text" | "json";
		timeoutMs?: number;
		waitSeed?: boolean;
		waitWarmed?: boolean;
		/** Stdout as a regular file, as `> out.json` gives it, instead of a pipe. */
		stdoutFile?: boolean;
	} = {},
) {
	const root = tempDir("buncargo-detach-");
	const detach = join(import.meta.dir, "dev-detach.ts");
	writeFileSync(join(root, "run.ts"), script(root));
	writeFileSync(
		join(root, "parent.ts"),
		`import { runDetached } from ${JSON.stringify(detach)};
process.exitCode = await runDetached({
	root: ${JSON.stringify(root)},
	keep: false,
	json: ${options.json === true},
	argv: ["bun", ${JSON.stringify(join(root, "run.ts"))}],
	timeoutMs: ${options.timeoutMs ?? 10_000},
	timing: ${JSON.stringify(options.timing)},
	waitSeed: ${options.waitSeed === true},
	waitWarmed: ${options.waitWarmed === true},
});
`,
	);
	// Not `spawnSync`: it blocks the whole test process while the run comes
	// up, and other files running in it then miss their 5 s timeouts.
	const stdoutPath = join(root, "stdout.out");
	const stdoutFd = options.stdoutFile ? openSync(stdoutPath, "w") : undefined;
	let child: Bun.Subprocess<"ignore", "pipe" | number, "pipe">;
	try {
		child = Bun.spawn([process.execPath, join(root, "parent.ts")], {
			cwd: root,
			env: envWith({
				HOME: join(root, "home"),
				BUNCARGO_SYSTEMD_SCOPE: "0",
				NO_COLOR: "1",
			}),
			stdout: stdoutFd ?? "pipe",
			stderr: "pipe",
		});
	} finally {
		if (stdoutFd !== undefined) closeSync(stdoutFd);
	}
	const [piped, stderr, code] = await Promise.all([
		child.stdout instanceof ReadableStream
			? new Response(child.stdout).text()
			: "",
		new Response(child.stderr).text(),
		child.exited,
	]);
	const stdout = options.stdoutFile ? readFileSync(stdoutPath, "utf8") : piped;
	return {
		code,
		stdout: Bun.stripANSI(stdout),
		stderr: Bun.stripANSI(stderr)
			.trimEnd()
			.split("\n")
			.map((line) => line.trim()),
	};
}

it(
	"exits 1 with the run's output, and the exit last, when it left no report",
	async () => {
		const { code, stdout, stderr } = await detachInProcess(
			() => 'console.error("boom"); process.exit(3);',
		);
		expect(code).toBe(1);
		expect(stdout).toContain("boom");
		expect(stderr.at(-2)).toBe(
			"❌ The run exited with code 3 before its apps came up.",
		);
		expect(stderr.at(-1)).toStartWith("Full output: ");
	},
	SPAWNS_MS,
);

/** {@link detachInProcess} with `--json`: its document, the run stopped by its pid. */
async function detachJson(
	script: (root: string) => string,
	options: Omit<Parameters<typeof detachInProcess>[1], "json"> = {},
) {
	const { code, stdout } = await detachInProcess(script, {
		...options,
		json: true,
	});
	// `JSON.parse` throws on anything beside the document.
	const document = JSON.parse(stdout) as DetachedResultJson;
	// An already running stack is this test's own process.
	if (document.pid !== process.pid) process.kill(document.pid, "SIGTERM");
	return { code, document };
}

it(
	"prints exactly one JSON document, whatever the run prints, also to a regular file",
	async () => {
		const { code, document } = await detachJson(
			standIn({
				report: {
					hostsWarnings: ["Named URLs unavailable: the daemon is down."],
				},
			}),
			{ stdoutFile: true },
		);
		expect(code).toBe(0);
		expect(readFileSync(document.log, "utf8")).toContain('"from":"run"');
		expect(document).toEqual({
			version: 1,
			outcome: "up",
			exitCode: 0,
			pid: expect.any(Number),
			log: expect.any(String),
			idleLimitMs: null,
			portOffset: null,
			apps: [
				{
					name: "api",
					status: "ready",
					url: "http://localhost:3000",
					loopbackUrl: null,
				},
			],
			services: [],
			notStarted: [],
			hostsWarnings: ["Named URLs unavailable: the daemon is down."],
			linkWarnings: [],
			failures: [],
		});
	},
	SPAWNS_MS,
);

describe("dev --detach --timing", () => {
	const startup = {
		totalMs: 3342,
		phases: [{ name: "seed", durationMs: 3008 }],
		counters: { subprocesses: 2 },
	};
	// Its breakdown comes a moment after it is up, as with a seed after its apps.
	const reportsStartup = `setTimeout(() => report(${JSON.stringify({ startup })}), 300);`;
	const run = standIn({ afterwards: reportsStartup });

	it(
		"waits for the run's breakdown and prints it after the outcome",
		async () => {
			const { code, stdout } = await detachInProcess(run, { timing: "text" });
			stopPrinted(stdout);
			expect(code).toBe(0);
			const lines = stdout.split("\n");
			const section = lines.findIndex((line) => line.includes("Startup"));
			expect(section).toBeGreaterThan(
				lines.findIndex((line) => line.includes("Running in the background")),
			);
			expect(stdout).toMatch(/seed\s+3008ms/);
			expect(stdout).toMatch(/total\s+3342ms/);
		},
		SPAWNS_MS,
	);

	it(
		"waits for it from a run with no apps too",
		async () => {
			const { code, stdout } = await detachInProcess(
				standIn({
					report: { expectApps: false },
					run: { apps: [] },
					afterwards: reportsStartup,
				}),
				{ timing: "text" },
			);
			stopPrinted(stdout);
			expect(code).toBe(0);
			expect(stdout).toMatch(/total\s+3342ms/);
		},
		SPAWNS_MS,
	);

	it(
		"still exits 0 when the breakdown is not there by the deadline",
		async () => {
			const { code, stdout } = await detachInProcess(
				standIn({}),
				// Room for the run to come up on a slow runner; its breakdown never does.
				{ timing: "text", timeoutMs: 4_000 },
			);
			stopPrinted(stdout);
			expect(code).toBe(0);
			expect(stdout).toContain("Running in the background");
			expect(stdout).not.toContain("Startup");
		},
		SPAWNS_MS,
	);

	it(
		"prints the buncargo.startup line for --timing-json",
		async () => {
			const { stdout } = await detachInProcess(run, { timing: "json" });
			stopPrinted(stdout);
			expect(stdout).toContain(
				JSON.stringify({ type: "buncargo.startup", ...startup }),
			);
		},
		SPAWNS_MS,
	);
});

describe("dev --detach and the seed after the apps", () => {
	const startup = {
		totalMs: 9000,
		phases: [{ name: "seed", durationMs: 6000 }],
		counters: {},
	};
	const seed = {
		command: "pnpm seed",
		startedAt: "2026-12-10T00:00:00.000Z",
	};
	// Up at once with its seed running; the seed ends (as `ends`) after 600 ms,
	// and the breakdown is reported then, as a real run does.
	const seeded = (ends: "succeeded" | "failed") => {
		const ended = { seed: { ...seed, status: ends, durationMs: 600 } };
		const breakdown = ends === "succeeded" ? { startup } : {};
		return standIn({
			run: {
				seedPlanned: true,
				seed: { ...seed, status: "running" },
			},
			afterwards: `setTimeout(async () => {
	await patch(${JSON.stringify(ended)});
	report(${JSON.stringify(breakdown)});
}, 600);`,
		});
	};

	it(
		"returns before the seed with --timing, and says where its timing comes from",
		async () => {
			const { code, stdout, stderr } = await detachInProcess(
				seeded("succeeded"),
				{ timing: "text" },
			);
			stopPrinted(stdout);
			expect(code).toBe(0);
			expect(stdout).toContain("Running in the background");
			expect(stdout).not.toContain("Startup");
			expect(stderr.join("\n")).toContain("--wait-seed --timing");

			const { document } = await detachJson(seeded("succeeded"), {
				timing: "json",
			});
			expect(document.seed?.status).toBe("running");
			expect(document.startup).toBeUndefined();
		},
		SPAWNS_MS,
	);

	it(
		"waits for the seed with --wait-seed, and then for the breakdown",
		async () => {
			const { code, document } = await detachJson(seeded("succeeded"), {
				timing: "json",
				waitSeed: true,
			});
			expect(code).toBe(0);
			expect(document).toMatchObject({
				outcome: "up",
				seed: { status: "succeeded", durationMs: 600 },
				startup,
			});
		},
		SPAWNS_MS,
	);

	it(
		"exits 1 as wait --seed does when the seed failed, the apps left running",
		async () => {
			const { code, document } = await detachJson(seeded("failed"), {
				waitSeed: true,
			});
			expect(code).toBe(WAIT_EXIT.failed);
			expect(document).toMatchObject({
				outcome: "failed",
				apps: [{ name: "api", status: "ready" }],
				seed: { status: "failed" },
				failures: [
					{ step: "seed", cause: expect.stringContaining("pnpm seed") },
				],
			});
		},
		SPAWNS_MS,
	);
});

// The cause last: an agent reads the output through `| tail`.
it(
	"ends a failed detached run with the run's own failure block",
	async () => {
		const { code, stdout, stderr } = await detachInProcess(
			(root) => `${RUN_IMPORTS}
console.log("⚠ Loopback URLs point at this checkout: noise");
recordDetachedReport(${JSON.stringify(root)}, {
	failures: [{
		cause: "The seed failed with exit code 1: \`bun run seed.ts\`",
		step: "seed",
		output: ["dataQualityDuplicatesSeeder: MISSING_SECRETS"],
		hints: [],
		next: ["fix it, then \`buncargo dev --seed\` runs only the seed again"],
	}],
});
process.exit(1);
`,
		);
		expect(code).toBe(1);
		expect(stdout).toContain("The run exited with code 1");
		expect(stdout).not.toContain("noise");
		expect(stderr).toEqual([
			"❌ The seed failed with exit code 1: `bun run seed.ts`",
			"Last lines of seed:",
			"dataQualityDuplicatesSeeder: MISSING_SECRETS",
			"Next: fix it, then `buncargo dev --seed` runs only the seed again",
		]);
	},
	SPAWNS_MS,
);

// An app that never came up is stopped before the run reports it failed.
it(
	"waits for the report of an app the registry says stopped",
	async () => {
		const failure = {
			cause: 'App "api" did not become ready',
			step: "api",
			output: ["the real cause"],
			hints: [],
			next: [],
		};
		const { code, stdout, stderr } = await detachInProcess(
			standIn({
				run: { apps: [{ ...READY_API, status: "stopped" }] },
				afterwards: `await Bun.sleep(400);
report(${JSON.stringify({ failures: [failure] })});
await patch({ apps: [{ name: "api", status: "failed" }] });`,
			}),
		);
		stopPrinted(stdout);
		expect(code).toBe(1);
		expect(stderr).toContain("the real cause");
	},
	SPAWNS_MS,
);

it("loads the config once, in the background run", async () => {
	const root = tempDir("buncargo-detach-");
	const loads = join(root, "loads");
	const [port] = freePorts(1);
	writeFileSync(join(root, "package.json"), "{}");
	writeFileSync(
		join(root, "serve.ts"),
		'Bun.serve({ port: Number(process.env.PORT), fetch: () => new Response("ok") });',
	);
	const config = {
		projectPrefix: "detach-once",
		services: {},
		apps: { app: { port, devCommand: `${process.execPath} serve.ts` } },
		options: { worktreeIsolation: false, hosts: false },
	};
	writeFileSync(
		join(root, "dev.config.ts"),
		`import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(loads)}, \`\${process.pid}\\n\`);
export default ${JSON.stringify(config)};`,
	);
	await standInForWatchdog(root);
	const env = {
		HOME: root,
		CI: "1",
		BUNCARGO_PORT_OFFSET: "0",
		BUNCARGO_HOSTS: "0",
		BUNCARGO_SYSTEMD_SCOPE: "0",
	};
	try {
		// Spawned by hand: the test compares the loader's pid with this one.
		const detach = Bun.spawn([...CLI, "dev", "--detach"], {
			cwd: root,
			env: envWith(env),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(detach.stdout).text(),
			new Response(detach.stderr).text(),
			detach.exited,
		]);
		expect({ exitCode, stdout, stderr }).toMatchObject({ exitCode: 0 });
		const loaders = readFileSync(loads, "utf8").trim().split("\n");
		expect(loaders).toHaveLength(1);
		expect(loaders[0]).not.toBe(String(detach.pid));
	} finally {
		await spawnCli(root, ["stop", "--all"], { env });
	}
}, 60_000);

describe("readDetachedReport", () => {
	const report = (document: unknown) => {
		const root = tempDir("buncargo-report-");
		const path = detachedReportPath(root, 4242);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify(document));
		return readDetachedReport(root, 4242);
	};
	const lists = { setupHints: [], failures: [], hostsWarnings: [] };

	it("refuses a report with a missing or malformed field", () => {
		expect(report({ setupHints: [], failures: [] })).toBeUndefined();
		expect(report({ ...lists, hostsWarnings: "none" })).toBeUndefined();
		expect(report({ ...lists, failures: [{ cause: "?" }] })).toBeUndefined();
		expect(report({ ...lists, expectApps: "yes" })).toBeUndefined();
		expect(report(null)).toBeUndefined();
	});
});

// A run on named hosts, with a service and a profile.
const API_ROW = {
	name: "api",
	port: 3250,
	url: "https://api.stub.localhost",
	openUrl: "https://api.stub.localhost",
	loopbackUrl: "http://localhost:3250",
	status: "ready",
};
const POSTGRES_ROW = {
	name: "postgres",
	port: 5682,
	url: "postgresql://localhost:5682/app",
	loopbackUrl: "postgresql://localhost:5682/app",
	status: "ready",
};
const FILLED = {
	apps: [
		{
			name: "api",
			status: "ready",
			url: "https://api.stub.localhost",
			loopbackUrl: "http://localhost:3250",
		},
	],
	services: [
		{
			name: "postgres",
			status: "ready",
			url: "postgresql://localhost:5682/app",
			loopbackUrl: "postgresql://localhost:5682/app",
		},
	],
};

it(
	"fills dev --detach --json with loopbackUrl, services, portOffset and profile",
	async () => {
		const { code, document } = await detachJson(
			standIn({
				report: { portOffset: 250 },
				run: { profile: "minimal", apps: [API_ROW], services: [POSTGRES_ROW] },
			}),
		);
		expect(code).toBe(0);
		expect(document).toMatchObject({
			...FILLED,
			outcome: "up",
			portOffset: 250,
			profile: "minimal",
		});
	},
	SPAWNS_MS,
);

it(
	"describes the live run when the detached one exits 0 on an already running stack",
	async () => {
		const seed = { command: "bun seed", status: "succeeded", durationMs: 1200 };
		const { pid } = process;
		const { code, document } = await detachJson(
			standIn({
				run: {
					pid,
					profile: "core",
					apps: [{ ...API_ROW, pid }],
					services: [POSTGRES_ROW],
					seed: { ...seed, startedAt: "2026-12-10T00:00:00.000Z" },
				},
				afterwards: "process.exit(0);",
			}),
		);
		expect(code).toBe(0);
		expect(document).toMatchObject({
			...FILLED,
			outcome: "finished",
			exitCode: 0,
			pid,
			profile: "core",
			seed,
		});
	},
	SPAWNS_MS,
);

it(
	"waits for configured warm routes with --wait-warmed and surfaces 5xx warm failures",
	async () => {
		const { code, document } = await detachJson(
			standIn({
				report: { notStarted: ["mobile"] },
				run: { apps: [{ ...READY_API, warm: ["/login"] }] },
				afterwards: `setTimeout(() => patch({
	milestones: [{
		app: "api",
		pid: process.pid,
		text: "warming /login failed: HTTP 500",
		at: new Date().toISOString(),
		failed: true,
	}],
}), 150);`,
			}),
			{ waitWarmed: true },
		);
		expect(code).toBe(1);
		expect(document.outcome).toBe("failed");
		expect(document.notStarted).toEqual(["mobile"]);
		expect(document.failures[0]).toMatchObject({
			code: "APP_FAILED",
			step: "api",
			cause: expect.stringContaining("HTTP 500"),
		});
	},
	SPAWNS_MS,
);
