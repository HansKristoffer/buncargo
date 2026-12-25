import { expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { AppLogs } from "../../core/process/app-logs";
import { loadRuns, publishRun, retireRuns } from "../../core/run-registry";
import { ownRunEntry } from "../../core/run-registry.testing";
import { envWith, useTempDirs } from "../../core/test-env.testing";
import { CLI, runCli } from "../cli.testing";

const tempDir = useTempDirs();

/** `buncargo logs <args> --root=<root>`, uncoloured. */
const logs = (root: string, ...args: string[]) =>
	runCli(root, ["logs", ...args, `--root=${root}`], {
		env: { NO_COLOR: "1" },
	});

it("prints one app's errors from the latest run", () => {
	const root = tempDir("buncargo-logs-cmd-");
	const old = new AppLogs(root, "older", new Date(Date.UTC(2026, 0, 1)));
	old.write("shopify", "Error: from the previous run");
	old.flush();
	const latest = new AppLogs(root, "newer");
	latest.write("shopify", "compiling");
	latest.write("shopify", "Error: extension build failed");
	latest.write("api", "GET / 200");
	latest.flush();

	const errors = logs(root, "shopify", "--errors").stdout;
	expect(errors).toContain("Error: extension build failed");
	expect(errors).not.toContain("compiling");
	expect(errors).not.toContain("previous run");

	const all = Bun.stripANSI(logs(root).stdout);
	expect(all).toContain("shopify compiling");
	expect(all).toContain("api GET / 200");

	const missing = logs(root, "web");
	expect(missing.exitCode).toBe(1);
	expect(missing.stderr + missing.stdout).toContain('No log for "web"');
});

it("keeps an error's structured block together, and skips a notice that says failed", () => {
	const root = tempDir("buncargo-logs-block-");
	const written = new AppLogs(root, "run");
	for (const line of [
		"[core] INFO: Failed to read crontab, cron is disabled",
		"[ERROR] job.completed {",
		"  name: 'sync',",
		'  error_type: "Error",',
		"}",
		"GET / 200",
	])
		written.write("worker", line);
	written.write("api", "listening");
	written.flush();

	const printed = Bun.stripANSI(logs(root, "--errors").stdout)
		.trimEnd()
		.split("\n")
		.map((line) => line.slice("00:00:00 ".length));
	expect(printed).toEqual([
		"worker [ERROR] job.completed {",
		"worker   name: 'sync',",
		'worker   error_type: "Error",',
		"worker }",
	]);
});

it("keeps block and stack context across --since even when clocks go backwards", () => {
	const root = tempDir("buncargo-logs-since-");
	const written = new AppLogs(root, "since");
	const old = new Date(0);
	const now = new Date();
	for (const app of ["api", "worker"]) {
		for (let i = 0; i < 250; i++) written.write(app, "ok", old);
	}
	written.write("api", "[ERROR] job failed {  ", old);
	for (let i = 0; i < 199; i++) written.write("api", "  field: 1,", old);
	written.write("api", "}", now);
	written.write("api", "Error: too early to print", old);
	written.write("api", "    at request", now);
	written.write("worker", "[INFO] request [", old);
	written.write("worker", '  "Error: just data"', now);
	written.write("worker", "]", now);
	written.flush();

	const result = logs(root, "--since=5m", "--errors", "--tail=2", "--json");
	expect(result.exitCode).toBe(0);
	expect(JSON.parse(result.stdout).lines).toEqual([
		{ app: "api", time: now.toISOString(), text: "}" },
		{ app: "api", time: now.toISOString(), text: "    at request" },
	]);
});

it("keeps the later app's tied block when earlier apps already fill the error tail", () => {
	const root = tempDir("buncargo-logs-ties-");
	const written = new AppLogs(root, "ties");
	const old = new Date(0);
	const now = new Date(1_000);
	for (const app of ["api", "web", "worker"]) {
		for (let i = 0; i < 250; i++) written.write(app, "Error: stale", old);
		written.write(app, "[ERROR] response {", old);
		written.write(app, `  app: ${app},`, now);
		written.write(app, "}", now);
		written.write(app, "Error: clock moved back", old);
	}
	written.flush();

	const all = logs(root, "--errors", "--json");
	const tail = logs(root, "--errors", "--tail=2", "--json");
	expect(JSON.parse(tail.stdout).lines).toEqual(
		JSON.parse(all.stdout).lines.slice(-2),
	);
});

/** A live run of `apps` in `root`, owned by this test process, with a log line each. */
async function liveRun(
	root: string,
	sessionId: string,
	apps: string[],
	at: Date,
) {
	await publishRun({
		...ownRunEntry({
			sessionId,
			projectPrefix: "logs",
			projectName: "logs-test",
			root,
		}),
		startedAt: at.toISOString(),
		apps: apps.map((name) => ({
			name,
			pid: process.pid,
			port: 0,
			url: "",
			loopbackUrl: "",
			status: "ready" as const,
		})),
	});
	const written = new AppLogs(root, sessionId, at);
	for (const app of apps) written.write(app, `${app} of ${sessionId}`);
	written.flush();
}

// `dev --apps=api`, then `dev --apps=web` in the same checkout: `logs api`
// read only the newest directory, web's, and found no log for api.
it("reads the live run that runs the app, not the newest one", async () => {
	const root = tempDir("buncargo-logs-two-");
	const sessions = ["aaaaaaaa-api-run", "bbbbbbbb-web-run"];
	try {
		await liveRun(
			root,
			sessions[0] as string,
			["api"],
			new Date(Date.UTC(2026, 0, 1)),
		);
		await liveRun(
			root,
			sessions[1] as string,
			["web"],
			new Date(Date.UTC(2026, 0, 2)),
		);
		const api = logs(root, "api");
		expect(api.exitCode).toBe(0);
		expect(api.stdout).toContain("api of aaaaaaaa-api-run");
		expect(logs(root, "--run=aaaaaaaa-api-run").stdout).toContain(
			"api of aaaaaaaa-api-run",
		);
		expect(logs(root).stdout).toContain("web of bbbbbbbb-web-run");
		expect(logs(root, "--run=cccccccc").exitCode).toBe(1);
	} finally {
		await retireRuns(
			(await loadRuns()).filter((run) => sessions.includes(run.sessionId)),
		);
	}
});

it("ends -f once its run has ended", async () => {
	const root = tempDir("buncargo-logs-follow-");
	const sessionId = "dddddddd-follow";
	try {
		await liveRun(root, sessionId, ["api"], new Date());
		const follow = Bun.spawn([...CLI, "logs", "api", "-f", `--root=${root}`], {
			env: envWith({ NO_COLOR: "1" }),
			stdout: "pipe",
		});
		const reader = follow.stdout.getReader();
		const first = await reader.read();
		expect(new TextDecoder().decode(first.value)).toContain(
			"api of dddddddd-follow",
		);

		await retireRuns(
			(await loadRuns()).filter((run) => [sessionId].includes(run.sessionId)),
		);
		expect(await follow.exited).toBe(0);
	} finally {
		await retireRuns(
			(await loadRuns()).filter((run) => [sessionId].includes(run.sessionId)),
		);
	}
});

it("merges large app logs without passing each line as a function argument", () => {
	const root = tempDir("buncargo-logs-burst-");
	const logsDir = new AppLogs(root, "large");
	const history = "2026-01-01T00:00:00.000Z ok\n".repeat(180_000);
	writeFileSync(
		logsDir.file("api"),
		`${history}2026-01-01T00:00:02.000Z last\n`,
	);
	writeFileSync(logsDir.file("web"), "2026-01-01T00:00:01.000Z middle\n");
	const result = logs(root, "--tail=2", "--json");
	expect(result.exitCode).toBe(0);
	expect(JSON.parse(result.stdout).lines).toMatchObject([
		{ app: "web", text: "middle" },
		{ app: "api", text: "last" },
	]);
});

it("limits output with --tail / -n after filtering and supports --json", () => {
	const root = tempDir("buncargo-logs-tail-");
	const written = new AppLogs(root, "tail-run");
	written.write("admin", "line 1");
	written.write("admin", "Error: first problem");
	written.write("admin", "line 2");
	written.write("admin", "Error: second problem");
	written.write("admin", "line 3");
	written.write("admin", "Error: third problem");
	written.write("api", "api ok");
	written.flush();

	const tailed = logs(root, "admin", "--tail", "2");
	expect(tailed.exitCode).toBe(0);
	const tailLines = tailed.stdout.trim().split("\n");
	expect(tailLines).toHaveLength(2);
	expect(tailLines[0]).toContain("line 3");
	expect(tailLines[1]).toContain("Error: third problem");

	// `-n` applies after `--errors` filtering, not before.
	const errorTail = logs(root, "admin", "--errors", "-n", "2");
	expect(errorTail.exitCode).toBe(0);
	const errorLines = errorTail.stdout.trim().split("\n");
	expect(errorLines).toHaveLength(2);
	expect(errorLines[0]).toContain("Error: second problem");
	expect(errorLines[1]).toContain("Error: third problem");

	// `--json` prints one LogsJson document on stdout.
	const jsonRes = logs(root, "admin", "--errors", "--tail=2", "--json");
	expect(jsonRes.exitCode).toBe(0);
	const parsed = JSON.parse(jsonRes.stdout);
	expect(parsed.version).toBe(1);
	expect(parsed.root).toBe(root);
	expect(parsed.app).toBe("admin");
	expect(parsed.lines.map((entry: { text: string }) => entry.text)).toEqual([
		"Error: second problem",
		"Error: third problem",
	]);

	// `--json` and `-f` emit a valid JSON error envelope on stdout.
	const conflict = logs(root, "admin", "--json", "-f");
	expect(conflict.exitCode).toBe(1);
	const conflictJson = JSON.parse(conflict.stdout);
	expect(conflictJson).toMatchObject({
		version: 1,
		ok: false,
		exitCode: 1,
	});
	expect(conflictJson.error).toContain(
		"--json and --follow do not go together",
	);

	// Missing app and missing logs dir with `--json` emit valid JSON error envelopes.
	const missingApp = logs(root, "unknown-app", "--json");
	expect(missingApp.exitCode).toBe(1);
	expect(JSON.parse(missingApp.stdout)).toMatchObject({
		version: 1,
		ok: false,
		exitCode: 1,
	});

	const emptyRoot = tempDir("buncargo-logs-empty-");
	const noLogs = logs(emptyRoot, "--json");
	expect(noLogs.exitCode).toBe(1);
	expect(JSON.parse(noLogs.stdout)).toMatchObject({
		version: 1,
		ok: false,
		exitCode: 1,
	});
});

it("matches Next.js and HTTP 5xx response lines in `logs --errors` without matching 200s", () => {
	const root = tempDir("buncargo-logs-5xx-");
	const written = new AppLogs(root, "http-5xx");
	written.write("web", " GET /dashboard 200 in 500ms");
	written.write("web", " GET /api/orders 500 in 42ms");
	written.write("web", " POST /login 502 in 1.2s");
	written.write("web", "HTTP/1.1 503 Service Unavailable");
	written.write("web", "listening on http://localhost:5000");
	written.flush();

	const res = logs(root, "web", "--errors", "--json");
	expect(res.exitCode).toBe(0);
	const parsed = JSON.parse(res.stdout) as { lines: { text: string }[] };
	expect(parsed.lines.map((line) => line.text)).toEqual([
		" GET /api/orders 500 in 42ms",
		" POST /login 502 in 1.2s",
		"HTTP/1.1 503 Service Unavailable",
	]);
});
