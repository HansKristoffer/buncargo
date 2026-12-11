import { describe, expect, it } from "bun:test";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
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
	detachedArgv,
	detachedLogPath,
	detachedReportPath,
	pruneDetachedFiles,
	readDetachedReport,
	runDetached,
	settledRun,
	unreportedApps,
} from "./dev-detach";
import type { DetachedResultJson } from "./json-documents";

const tempDir = useTempDirs();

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

	// Attached `dev` exits 0 when every selected app already runs elsewhere;
	// the detached one exited 1 for the same run.
	it("exits 0 with the run's own words when it had nothing to start", async () => {
		const { code, printed } = await detach(
			'console.log("Selected apps are already running. Nothing to start.");',
		);
		expect(code).toBe(0);
		expect(printed).toContain("Nothing to start.");
	});

	// A second `dev --detach` in the same checkout truncated the log and
	// deleted the report of the first, which was still writing both. Then a
	// shared log rotated aside lost it: the third run's rotation renamed over
	// the file the first still wrote.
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

describe("pruneDetachedFiles", () => {
	/** A pid that has exited: its run is over. */
	async function deadPid(): Promise<number> {
		const child = Bun.spawn(["true"]);
		await child.exited;
		return child.pid;
	}

	function logsDir() {
		const root = tempDir("buncargo-prune-");
		const logs = join(root, ".buncargo", "logs");
		mkdirSync(logs, { recursive: true });
		return { root, logs };
	}

	/** Write `name` last modified at `mtimeMs`. */
	function file(logs: string, name: string, mtimeMs: number): string {
		const path = join(logs, name);
		writeFileSync(path, "{}");
		utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
		return path;
	}

	// The parent polls every 250ms: a child that wrote its report and died
	// lost it to a second `dev --detach` pruning in between.
	it("keeps a dead run's report for a minute, for its parent to read", async () => {
		const { root, logs } = logsDir();
		const now = Date.now();
		const pid = await deadPid();
		const fresh = file(logs, `detached-report-${pid}.json`, now - 1_000);
		pruneDetachedFiles(root, now);
		expect(existsSync(fresh)).toBe(true);
		pruneDetachedFiles(root, now + 60_000);
		expect(existsSync(fresh)).toBe(false);
	});

	it("keeps a live run's report however old", async () => {
		const { root, logs } = logsDir();
		const now = Date.now();
		const live = file(
			logs,
			`detached-report-${process.pid}.json`,
			now - 3_600_000,
		);
		pruneDetachedFiles(root, now);
		expect(existsSync(live)).toBe(true);
	});

	// Each run's log is its own; the newest ended one stays, as the log of the
	// run before did.
	it("keeps the newest ended run's log and drops the older ones", async () => {
		const { root, logs } = logsDir();
		const now = Date.now();
		const [older, newer] = [await deadPid(), await deadPid()];
		const olderLog = file(logs, `detached-${older}.log`, now - 7_200_000);
		const newerLog = file(logs, `detached-${newer}.log`, now - 3_600_000);
		const live = file(logs, `detached-${process.pid}.log`, now - 9_000_000);
		pruneDetachedFiles(root, now);
		expect(existsSync(olderLog)).toBe(false);
		expect(existsSync(newerLog)).toBe(true);
		expect(existsSync(live)).toBe(true);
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

/**
 * `runDetached` in a process of its own over a stand-in run script, for the
 * failure paths: their last lines are written past Bun's stderr buffer, which
 * no console patch in this process sees.
 */
// Each test that spawns a detached run with Bun: 5 to 6 s on a busy macOS
// runner, past the default 5 s.
const SPAWNS_MS = 20_000;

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

// `dev --detach` had no JSON, and learned of a named-hosts fallback by
// grepping its run's log for one sentence; the run now reports it.
it(
	"prints the DetachedResultJson document, with the run's named-hosts warnings",
	async () => {
		const detach = join(import.meta.dir, "dev-detach.ts");
		const registry = join(import.meta.dir, "..", "core", "run-registry.ts");
		const { code, stdout } = await detachInProcess(
			(root) => `import { recordDetachedReport } from ${JSON.stringify(detach)};
import { buildRunEntry, publishRun } from ${JSON.stringify(registry)};
const root = ${JSON.stringify(root)};
for (let line = 0; line < 200; line++) console.log(JSON.stringify({ line, from: "run" }));
recordDetachedReport(root, (report) => ({
	...report,
	expectApps: true,
	hostsWarnings: ["Named URLs unavailable: the daemon is down."],
}));
await publishRun({
	...buildRunEntry({ sessionId: "json", projectPrefix: "stub", projectName: "stub-json", root, isWorktree: false }),
	apps: [{ name: "api", port: 3000, url: "", loopbackUrl: "", openUrl: "http://localhost:3000", status: "ready" }],
});
setTimeout(() => {}, 30_000);
`,
			{ json: true },
		);
		const document = JSON.parse(stdout) as DetachedResultJson;
		// The stand-in run waits to be stopped.
		process.kill(document.pid, "SIGTERM");
		expect(code).toBe(0);
		expect(Object.keys(document).sort()).toEqual([
			"apps",
			"exitCode",
			"failures",
			"hostsWarnings",
			"idleLimitMs",
			"linkWarnings",
			"log",
			"notStarted",
			"outcome",
			"pid",
			"portOffset",
			"services",
			"version",
		]);
		expect(document).toMatchObject({
			version: 1,
			outcome: "up",
			exitCode: 0,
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
			hostsWarnings: ["Named URLs unavailable: the daemon is down."],
			linkWarnings: [],
			failures: [],
		});
	},
	SPAWNS_MS,
);

// An agent's `dev --detach --json > boot.out` once failed to parse: a
// second document's tail followed the first. Two commands had redirected to
// one shared `/tmp` path, but the run writing to the parent's stdout would
// do the same, so pin it: the run's own output goes only to its log, and
// stdout holds one document whatever it is.
it(
	"prints exactly one JSON document to a regular file, as `> out.json` gives it",
	async () => {
		const detach = join(import.meta.dir, "dev-detach.ts");
		const registry = join(import.meta.dir, "..", "core", "run-registry.ts");
		const { code, stdout } = await detachInProcess(
			(root) => `import { recordDetachedReport } from ${JSON.stringify(detach)};
import { buildRunEntry, publishRun } from ${JSON.stringify(registry)};
const root = ${JSON.stringify(root)};
for (let line = 0; line < 200; line++) console.log(JSON.stringify({ line, from: "run" }));
recordDetachedReport(root, (report) => ({ ...report, expectApps: true }));
await publishRun({
	...buildRunEntry({ sessionId: "one", projectPrefix: "stub", projectName: "stub-one", root, isWorktree: false }),
	apps: [{ name: "api", port: 3000, url: "", loopbackUrl: "", openUrl: "http://localhost:3000", status: "ready" }],
});
setTimeout(() => {}, 30_000);
`,
			{ json: true, stdoutFile: true },
		);
		// `JSON.parse` throws on anything after the document.
		const document = JSON.parse(stdout) as DetachedResultJson;
		process.kill(document.pid, "SIGTERM");
		expect(code).toBe(0);
		expect(document.outcome).toBe("up");
		expect(readFileSync(document.log, "utf8")).toContain('"from":"run"');
	},
	SPAWNS_MS,
);

// `dev --detach --timing` printed nothing: the parent returned once the apps
// were up, and the run printed its breakdown only to its log, after a
// `seed.afterApps` finished.
describe("dev --detach --timing", () => {
	const detach = join(import.meta.dir, "dev-detach.ts");
	const registry = join(import.meta.dir, "..", "core", "run-registry.ts");
	const startup = {
		totalMs: 3342,
		phases: [{ name: "seed", durationMs: 3008 }],
		counters: { subprocesses: 2 },
	};
	// Up first, its breakdown a moment later (or never), as a run with a seed
	// after its apps. Without apps, it settles once its services are ready.
	const stand =
		(options: { apps: boolean; reports: boolean }) => (root: string) => {
			const apps = options.apps
				? '[{ name: "api", port: 3000, url: "", loopbackUrl: "", openUrl: "http://localhost:3000", status: "ready" }]'
				: "[]";
			return `import { recordDetachedReport } from ${JSON.stringify(detach)};
import { buildRunEntry, publishRun } from ${JSON.stringify(registry)};
const root = ${JSON.stringify(root)};
recordDetachedReport(root, (report) => ({ ...report, expectApps: ${options.apps} }));
await publishRun({
	...buildRunEntry({ sessionId: "timing", projectPrefix: "stub", projectName: "stub-timing", root, isWorktree: false }),
	apps: ${apps},
});
if (${options.reports}) setTimeout(() => {
	recordDetachedReport(root, (report) => ({ ...report, startup: ${JSON.stringify(startup)} }));
}, 300);
setTimeout(() => {}, 30_000);
`;
		};
	const run = stand({ apps: true, reports: true });
	const pidOf = (stdout: string) =>
		Number(/pid (\d+)/.exec(stdout)?.[1] ?? Number.NaN);

	it(
		"waits for the run's breakdown and prints it after the outcome",
		async () => {
			const { code, stdout } = await detachInProcess(run, { timing: "text" });
			process.kill(pidOf(stdout), "SIGTERM");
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
				stand({ apps: false, reports: true }),
				{ timing: "text" },
			);
			process.kill(pidOf(stdout), "SIGTERM");
			expect(code).toBe(0);
			expect(stdout).toMatch(/total\s+3342ms/);
		},
		SPAWNS_MS,
	);

	it(
		"still exits 0 when the breakdown is not there by the deadline",
		async () => {
			const { code, stdout } = await detachInProcess(
				stand({ apps: true, reports: false }),
				// Room for the run to come up on a slow runner; its breakdown never does.
				{ timing: "text", timeoutMs: 4_000 },
			);
			process.kill(pidOf(stdout), "SIGTERM");
			expect(code).toBe(0);
			expect(stdout).toContain("Running in the background");
			expect(stdout).not.toContain("Startup");
		},
		SPAWNS_MS,
	);

	it(
		"prints the buncargo.startup line for --timing-json, and carries it in --json",
		async () => {
			const line = await detachInProcess(run, { timing: "json" });
			process.kill(pidOf(line.stdout), "SIGTERM");
			expect(line.stdout).toContain(
				JSON.stringify({ type: "buncargo.startup", ...startup }),
			);

			const json = await detachInProcess(run, { timing: "json", json: true });
			const document = JSON.parse(json.stdout) as DetachedResultJson;
			process.kill(document.pid, "SIGTERM");
			expect(document.startup).toEqual(startup);
		},
		SPAWNS_MS,
	);
});

// `dev --detach --timing` waited for Kanpla's `seed.afterApps` seed (22 s
// warm, 47 s cold) where `dev --detach` returned at 12 s: asking for the
// timing changed when it returned. `--wait-seed` is the way to wait for it.
describe("dev --detach and the seed after the apps", () => {
	const detach = join(import.meta.dir, "dev-detach.ts");
	const registry = join(import.meta.dir, "..", "core", "run-registry.ts");
	const startup = {
		totalMs: 9000,
		phases: [{ name: "seed", durationMs: 6000 }],
		counters: {},
	};
	// Up at once with its seed running; the seed ends (as `ends`) after 600 ms,
	// and the breakdown is reported then, as a real run does.
	const stand = (ends: "succeeded" | "failed") => (root: string) =>
		`import { recordDetachedReport } from ${JSON.stringify(detach)};
import { buildRunEntry, patchRun, publishRun } from ${JSON.stringify(registry)};
const root = ${JSON.stringify(root)};
recordDetachedReport(root, (report) => ({ ...report, expectApps: true }));
const startedAt = new Date().toISOString();
await publishRun({
	...buildRunEntry({ sessionId: "seeded", projectPrefix: "stub", projectName: "stub-seeded", root, isWorktree: false }),
	apps: [{ name: "api", port: 3000, url: "", loopbackUrl: "", openUrl: "http://localhost:3000", status: "ready" }],
	seedPlanned: true,
	seed: { status: "running", command: "pnpm seed", startedAt },
});
setTimeout(async () => {
	await patchRun("seeded", { seed: { status: ${JSON.stringify(ends)}, command: "pnpm seed", startedAt, durationMs: 600 } });
	if (${JSON.stringify(ends)} === "succeeded") recordDetachedReport(root, (report) => ({ ...report, startup: ${JSON.stringify(startup)} }));
}, 600);
setTimeout(() => {}, 30_000);
`;

	it(
		"returns before the seed with --timing, and says where its timing comes from",
		async () => {
			const { code, stdout, stderr } = await detachInProcess(
				stand("succeeded"),
				{ timing: "text" },
			);
			process.kill(Number(/pid (\d+)/.exec(stdout)?.[1]), "SIGTERM");
			expect(code).toBe(0);
			expect(stdout).toContain("Running in the background");
			expect(stdout).not.toContain("Startup");
			expect(stderr.join("\n")).toContain("--wait-seed --timing");

			const json = await detachInProcess(stand("succeeded"), {
				timing: "json",
				json: true,
			});
			const document = JSON.parse(json.stdout) as DetachedResultJson;
			process.kill(document.pid, "SIGTERM");
			expect(document.seed?.status).toBe("running");
			expect(document.startup).toBeUndefined();
		},
		SPAWNS_MS,
	);

	it(
		"waits for the seed with --wait-seed, and then for the breakdown",
		async () => {
			const { code, stdout } = await detachInProcess(stand("succeeded"), {
				json: true,
				timing: "json",
				waitSeed: true,
			});
			const document = JSON.parse(stdout) as DetachedResultJson;
			process.kill(document.pid, "SIGTERM");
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
			const { code, stdout } = await detachInProcess(stand("failed"), {
				json: true,
				waitSeed: true,
			});
			const document = JSON.parse(stdout) as DetachedResultJson;
			process.kill(document.pid, "SIGTERM");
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

// `dev --detach | tail` showed "exited with code 1" first, a kilobyte-long
// warning after it and the cause somewhere above. The block that ends the
// output names the failed step and shows its last lines.
it(
	"ends a failed detached run with the run's own failure block",
	async () => {
		const detach = join(import.meta.dir, "dev-detach.ts");
		const { code, stdout, stderr } = await detachInProcess(
			(root) => `import { recordDetachedReport } from ${JSON.stringify(detach)};
console.log("⚠ Loopback URLs point at this checkout: noise");
recordDetachedReport(${JSON.stringify(root)}, (report) => ({
	...report,
	failures: [{
		cause: "The seed failed with exit code 1: \`bun run seed.ts\`",
		step: "seed",
		output: ["dataQualityDuplicatesSeeder: MISSING_SECRETS"],
		hints: [],
		next: ["fix it, then \`buncargo dev --seed\` runs only the seed again"],
	}],
}));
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

// An app that never came up is stopped before it is reported failed, so the
// registry said `stopped` first, and the parent printed a generic failure
// with no output before the run had written why.
it(
	"waits for the report of an app the registry says stopped",
	async () => {
		const detach = join(import.meta.dir, "dev-detach.ts");
		const registry = join(import.meta.dir, "..", "core", "run-registry.ts");
		const { code, stdout, stderr } = await detachInProcess(
			(root) => `import { recordDetachedReport } from ${JSON.stringify(detach)};
import { buildRunEntry, patchRun, publishRun } from ${JSON.stringify(registry)};
const entry = buildRunEntry({
	sessionId: "parked",
	projectPrefix: "stub",
	projectName: "stub-detach",
	root: ${JSON.stringify(root)},
	isWorktree: false,
});
recordDetachedReport(${JSON.stringify(root)}, (report) => ({ ...report, expectApps: true }));
await publishRun({
	...entry,
	apps: [{ name: "api", port: 3000, url: "", loopbackUrl: "", status: "stopped" }],
});
await Bun.sleep(400);
recordDetachedReport(${JSON.stringify(root)}, (report) => ({
	...report,
	failures: [{
		cause: 'App "api" did not become ready',
		step: "api",
		output: ["the real cause"],
		hints: [],
		next: [],
	}],
}));
await patchRun("parked", { apps: [{ name: "api", status: "failed" }] });
setTimeout(() => {}, 30_000);
`,
		);
		// The stand-in run waits to be stopped: by the pid it printed.
		const pid = Number(/pid (\d+) · output/.exec(stdout)?.[1]);
		if (pid) process.kill(pid, "SIGTERM");
		expect(code).toBe(1);
		expect(stderr).toContain("the real cause");
	},
	SPAWNS_MS,
);

// The parent built the whole environment to learn whether the selection has
// apps, and the background run built it again: twice the config load and
// port reads on every `dev --detach`.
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

	it("refuses a report without one of its lists or with a non-boolean expectApps", () => {
		expect(report({ setupHints: [], failures: [] })).toBeUndefined();
		expect(report({ ...lists, hostsWarnings: "none" })).toBeUndefined();
		expect(report({ ...lists, expectApps: "yes" })).toBeUndefined();
		expect(report(null)).toBeUndefined();
	});

	it("keeps a report whose lists hold malformed entries, without them", () => {
		const failure = {
			cause: "api exited with code 1",
			output: ["boom"],
			hints: [],
			next: ["buncargo logs api"],
		};
		expect(
			report({
				setupHints: ["run bun install", 3],
				failures: [failure, { cause: "no output" }],
				hostsWarnings: [null],
				expectApps: false,
				portOffset: 120,
			}),
		).toEqual({
			setupHints: ["run bun install"],
			failures: [failure],
			hostsWarnings: [],
			expectApps: false,
			portOffset: 120,
		});
	});
});

it(
	"enriches dev --detach --json with loopbackUrl, services, portOffset, and profile",
	async () => {
		const detach = join(import.meta.dir, "dev-detach.ts");
		const registry = join(import.meta.dir, "..", "core", "run-registry.ts");
		const { code, stdout } = await detachInProcess(
			(root) => `import { recordDetachedReport } from ${JSON.stringify(detach)};
import { buildRunEntry, publishRun } from ${JSON.stringify(registry)};
const entry = buildRunEntry({
	sessionId: "enriched",
	projectPrefix: "stub",
	projectName: "stub-detach",
	profile: "minimal",
	root: ${JSON.stringify(root)},
	isWorktree: false,
});
recordDetachedReport(${JSON.stringify(root)}, (report) => ({
	...report,
	expectApps: true,
	portOffset: 250,
}));
await publishRun({
	...entry,
	apps: [{
		name: "api",
		port: 3250,
		url: "https://api.stub.localhost",
		openUrl: "https://api.stub.localhost",
		loopbackUrl: "http://localhost:3250",
		status: "ready",
	}],
	services: [{
		name: "postgres",
		port: 5682,
		url: "postgresql://localhost:5682/app",
		loopbackUrl: "postgresql://localhost:5682/app",
		status: "ready",
	}],
});
setTimeout(() => {}, 30_000);
`,
			{ json: true },
		);
		const document = JSON.parse(stdout) as DetachedResultJson;
		process.kill(document.pid, "SIGTERM");
		expect(code).toBe(0);
		expect(document).toMatchObject({
			version: 1,
			outcome: "up",
			portOffset: 250,
			profile: "minimal",
			notStarted: [],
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
		});
	},
	SPAWNS_MS,
);

it(
	"populates live run pid, apps, services, profile and seed when detached child exits 0 on already-running stack",
	async () => {
		const registry = join(import.meta.dir, "..", "core", "run-registry.ts");
		const { code, stdout } = await detachInProcess(
			(
				root,
			) => `import { buildRunEntry, publishRun } from ${JSON.stringify(registry)};
await publishRun({
	...buildRunEntry({
		sessionId: "already-up",
		projectPrefix: "stub",
		projectName: "stub-already",
		profile: "core",
		root: ${JSON.stringify(root)},
		isWorktree: false,
	}),
	pid: ${process.pid},
	apps: [{
		name: "api",
		pid: ${process.pid},
		port: 3100,
		url: "https://api.stub.localhost",
		openUrl: "https://api.stub.localhost",
		loopbackUrl: "http://localhost:3100",
		status: "ready",
	}],
	services: [{
		name: "postgres",
		port: 5432,
		url: "postgresql://localhost:5432/app",
		loopbackUrl: "postgresql://localhost:5432/app",
		status: "ready",
	}],
	seed: {
		command: "bun seed",
		status: "succeeded",
		startedAt: "2026-12-10T00:00:00.000Z",
		durationMs: 1200,
	},
});
process.exit(0);
`,
			{ json: true },
		);
		expect(code).toBe(0);
		const document = JSON.parse(stdout) as DetachedResultJson;
		expect(document).toMatchObject({
			outcome: "finished",
			exitCode: 0,
			pid: process.pid,
			profile: "core",
			apps: [
				{
					name: "api",
					status: "ready",
					url: "https://api.stub.localhost",
					loopbackUrl: "http://localhost:3100",
				},
			],
			services: [
				{
					name: "postgres",
					status: "ready",
					url: "postgresql://localhost:5432/app",
					loopbackUrl: "postgresql://localhost:5432/app",
				},
			],
			seed: {
				command: "bun seed",
				status: "succeeded",
				durationMs: 1200,
			},
		});
	},
	SPAWNS_MS,
);

it(
	"waits for configured warm routes with --wait-warmed and surfaces 5xx warm failures",
	async () => {
		const detach = join(import.meta.dir, "dev-detach.ts");
		const registry = join(import.meta.dir, "..", "core", "run-registry.ts");
		const { code, stdout } = await detachInProcess(
			(root) => `import { recordDetachedReport } from ${JSON.stringify(detach)};
import { buildRunEntry, patchRun, publishRun } from ${JSON.stringify(registry)};
const root = ${JSON.stringify(root)};
recordDetachedReport(root, (report) => ({ ...report, expectApps: true, notStarted: ["mobile"] }));
await publishRun({
	...buildRunEntry({ sessionId: "warm-fail", projectPrefix: "stub", projectName: "stub-warm", root, isWorktree: false }),
	apps: [{
		name: "admin",
		pid: process.pid,
		port: 3200,
		url: "http://localhost:3200",
		openUrl: "http://localhost:3200",
		loopbackUrl: "http://localhost:3200",
		status: "ready",
		warm: ["/login"],
	}],
});
setTimeout(async () => {
	await patchRun("warm-fail", {
		milestones: [{
			app: "admin",
			pid: process.pid,
			text: "warming /login failed: HTTP 500",
			at: new Date().toISOString(),
			failed: true,
		}],
	});
}, 150);
setTimeout(() => {}, 30_000);
`,
			{ json: true, waitWarmed: true },
		);
		const document = JSON.parse(stdout) as DetachedResultJson;
		process.kill(document.pid, "SIGTERM");
		expect(code).toBe(1);
		expect(document.outcome).toBe("failed");
		expect(document.notStarted).toEqual(["mobile"]);
		expect(document.failures[0]).toMatchObject({
			code: "APP_FAILED",
			step: "admin",
		});
		expect(document.failures[0]?.cause).toContain("HTTP 500");
	},
	SPAWNS_MS,
);
