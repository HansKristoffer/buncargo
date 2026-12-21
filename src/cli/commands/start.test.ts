import { beforeEach, describe, expect, it } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	buildRunEntry,
	describeRun,
	findRunsByRoot,
	patchRun,
	publishRun,
} from "../../core/run-registry";
import { runApp } from "../../core/run-registry.testing";
import { interpolateCliName } from "../../core/runtime-flags";
import { useTempDirs, useTempHome } from "../../core/test-env.testing";
import { agentsGuide } from "../agents-guide";
import { runCli, spawnCli } from "../cli.testing";
import type { DetachedResultJson, StartJson } from "../json-documents";
import { checkProfileCompatibility } from "../profile-compat";
import { watchRestartRequests } from "../restart-requests";
import { START_EXIT } from "./start";

useTempHome();
const tempDir = useTempDirs();

describe("checkProfileCompatibility", () => {
	const profiles = {
		minimal: { apps: ["api"], env: { MODE: "dev" } },
		full: { apps: ["api", "admin"], env: { MODE: "dev" } },
		prod: { apps: ["api", "admin"], env: { MODE: "prod" } },
		guarded: {
			apps: ["api"],
			env: { MODE: "dev" },
			egressGuard: { mode: "block" as const },
		},
	};

	it("keeps a local HTTPS profile out of an ordinary supervisor", () => {
		expect(
			checkProfileCompatibility(
				{ login: { requireLocalHttps: true } },
				undefined,
				"login",
			),
		).toEqual({ compatible: false, diffFields: ["requireLocalHttps"] });
	});
	it("allows additive profiles that only change selected apps", () => {
		expect(checkProfileCompatibility(profiles, "minimal", "full")).toEqual({
			compatible: true,
		});
		expect(checkProfileCompatibility(profiles, "full", "full")).toEqual({
			compatible: true,
		});
	});

	it("rejects profiles that change env or egressGuard configuration", () => {
		expect(checkProfileCompatibility(profiles, "minimal", "prod")).toEqual({
			compatible: false,
			diffFields: ["env"],
		});
		expect(checkProfileCompatibility(profiles, "minimal", "guarded")).toEqual({
			compatible: false,
			diffFields: ["egressGuard"],
		});
	});
});

describe("BUNCARGO_CLI_NAME interpolation", () => {
	it("interpolates wrapper CLI name in help, help agents, subcommand help, and error footers without touching URLs or paths", () => {
		const env = { BUNCARGO_CLI_NAME: "kanpla-buncargo" };
		expect(
			interpolateCliName(
				"Run `bunx buncargo dev --down` or `buncargo secrets ls` (see ~/.buncargo/runs.json and https://github.com/HansKristoffer/buncargo)",
				env,
			),
		).toBe(
			"Run `kanpla-buncargo dev --down` or `kanpla-buncargo secrets ls` (see ~/.buncargo/runs.json and https://github.com/HansKristoffer/buncargo)",
		);

		const prev = process.env.BUNCARGO_CLI_NAME;
		process.env.BUNCARGO_CLI_NAME = "kanpla-buncargo";
		try {
			const guide = agentsGuide();
			expect(guide).toContain("kanpla-buncargo dev --detach");
			expect(guide).not.toContain("bunx buncargo");
			expect(guide).toContain("https://github.com/HansKristoffer/buncargo");
		} finally {
			if (prev === undefined) delete process.env.BUNCARGO_CLI_NAME;
			else process.env.BUNCARGO_CLI_NAME = prev;
		}

		const dir = tempDir("buncargo-cliname-");
		const help = runCli(dir, ["dev", "--help"], {
			env: { BUNCARGO_CLI_NAME: "kanpla-buncargo", NO_COLOR: "1" },
		});
		expect(help.exitCode).toBe(0);
		expect(help.stdout).toContain("Usage: kanpla-buncargo dev");
		expect(help.stdout).toContain("kanpla-buncargo logs");
	});
});

describe("dev --detach split-brain prevention and `buncargo start`", () => {
	let root: string;

	beforeEach(async () => {
		root = tempDir("buncargo-start-");
		writeFileSync(
			join(root, "dev.config.ts"),
			`export default {
				projectPrefix: "starttest",
				services: {},
				apps: {
					api: { port: 14100, devCommand: "true" },
					admin: { port: 14101, devCommand: "true" },
					web: { port: 14102, devCommand: "true" },
				},
				profiles: {
					minimal: { apps: ["api"], env: { MODE: "local" } },
					full: { apps: ["api", "admin", "web"], env: { MODE: "local" } },
					conflict: { apps: ["api", "admin"], env: { MODE: "remote" } },
				},
			};`,
		);
		await publishRun({
			...buildRunEntry({
				sessionId: "live-s1",
				projectPrefix: "starttest",
				projectName: "starttest",
				profile: "minimal",
				root,
				isWorktree: false,
			}),
			apps: [
				{
					name: "api",
					pid: process.pid,
					port: 14100,
					url: "https://api.starttest.localhost",
					openUrl: "https://api.starttest.localhost",
					loopbackUrl: "http://localhost:14100",
					status: "ready",
				},
			],
		});
	});

	it("validates invalid --profile synchronously before daemonizing on dev --detach --json", () => {
		const res = runCli(root, ["dev", "--profile=nope", "--detach", "--json"]);
		expect(res.exitCode).toBe(1);
		const doc = JSON.parse(res.stdout) as DetachedResultJson;
		expect(doc.outcome).toBe("failed");
		expect(doc.failures[0]?.cause).toContain('Unknown profile "nope"');
	});

	it("rejects conflicting profile switch with exit 2 without spawning a second supervisor", () => {
		const devRes = runCli(root, [
			"dev",
			"--profile=conflict",
			"--detach",
			"--json",
		]);
		expect(devRes.exitCode).toBe(2);
		const devDoc = JSON.parse(devRes.stdout) as DetachedResultJson;
		expect(devDoc.outcome).toBe("failed");
		expect(devDoc.pid).toBe(process.pid);
		expect(devDoc.failures[0]?.cause).toContain("Cannot switch from profile");

		const startRes = runCli(root, ["start", "--profile=conflict", "--json"]);
		expect(startRes.exitCode).toBe(START_EXIT.conflict);
		const startDoc = JSON.parse(startRes.stdout) as StartJson;
		expect(startDoc.exitCode).toBe(START_EXIT.conflict);
		expect(startDoc.failures?.[0]?.cause).toContain("profile config differs");
	});

	it("waits for a requested app that the live supervisor is already starting", async () => {
		await patchRun("live-s1", { restarting: ["api"] });
		const immediate = runCli(root, ["start", "api", "--json"]);
		expect(immediate.exitCode).toBe(0);
		const result = runCli(root, [
			"start",
			"api",
			"--wait",
			"--timeout=1",
			"--json",
		]);
		expect(result.exitCode).toBe(START_EXIT.timedOut);
		expect(JSON.parse(result.stdout)).toMatchObject({
			exitCode: START_EXIT.timedOut,
			apps: [{ name: "api", status: "starting" }],
		});
	});

	it("limits start --warmed to the selection while dev --wait-warmed checks the whole run", async () => {
		const [run] = await findRunsByRoot(root);
		const admin = runApp("admin", 14101, {
			pid: process.pid,
			warm: ["/login"],
			milestones: [
				{
					text: "warming /login answered 500",
					at: new Date().toISOString(),
					failed: true,
				},
			],
		});
		await describeRun({ ...run, apps: [...run.apps, admin] });
		const start = runCli(root, ["start", "api", "--warmed", "--json"]);
		expect(start.exitCode).toBe(0);
		const dev = runCli(root, [
			"dev",
			"api",
			"--detach",
			"--wait-warmed",
			"--json",
		]);
		expect(dev.exitCode).toBe(1);
		expect(JSON.parse(dev.stdout)).toMatchObject({
			outcome: "failed",
			failures: [{ code: "APP_FAILED", step: "admin" }],
		});
	});

	it("does not report a run that ended during the detached config precheck as up", () => {
		// Loading the config falls between selecting the live supervisor and
		// reading its final state. End the run at that exact point.
		appendFileSync(
			join(root, "dev.config.ts"),
			`
			import { findRunsByRoot, retireRuns } from ${JSON.stringify(Bun.resolveSync("../../core/run-registry", import.meta.dir))};
			await retireRuns(await findRunsByRoot(import.meta.dir));
		`,
		);
		const result = runCli(root, ["dev", "api", "--detach", "--json"]);
		expect(result.exitCode).toBe(1);
		const doc = JSON.parse(result.stdout) as DetachedResultJson;
		expect(doc.outcome).toBe("failed");
		expect(doc.failures[0]?.cause).toContain("ended");
		expect(doc.apps).toEqual([]);
	});

	it("merges additive apps in parallel via `start` (and `up` alias) with { url, loopbackUrl }", async () => {
		const started: string[] = [];
		let updateChain = Promise.resolve();
		const stop = watchRestartRequests(
			root,
			"live-s1",
			async (app) => {
				started.push(app);
				const task = updateChain.then(async () => {
					const current = (await findRunsByRoot(root)).find(
						(entry) => entry.sessionId === "live-s1",
					);
					if (current) {
						await describeRun({
							...current,
							apps: [
								...current.apps.filter((entry) => entry.name !== app),
								{
									name: app,
									pid: process.pid + 100,
									port: app === "admin" ? 14101 : 14102,
									url: `https://${app}.starttest.localhost`,
									openUrl: `https://${app}.starttest.localhost`,
									loopbackUrl: `http://localhost:${app === "admin" ? 14101 : 14102}`,
									status: "ready",
								},
							],
						});
					}
				});
				updateChain = task.catch(() => {});
				await task;
				return { status: "started", apps: [app] };
			},
			() => true,
		);
		try {
			const res = await spawnCli(root, ["up", "admin", "web", "--json"]);
			expect(res.exitCode).toBe(0);
			// Pure JSON on stdout even when invoked via `up` alias.
			const doc = JSON.parse(res.stdout) as StartJson;
			expect(doc).toMatchObject({
				version: 1,
				exitCode: 0,
				mode: "live",
				pid: process.pid,
				profile: "minimal",
			});
			expect(doc.apps).toEqual([
				expect.objectContaining({
					name: "admin",
					outcome: "started",
					url: "https://admin.starttest.localhost",
					loopbackUrl: "http://localhost:14101",
				}),
				expect.objectContaining({
					name: "web",
					outcome: "started",
					url: "https://web.starttest.localhost",
					loopbackUrl: "http://localhost:14102",
				}),
			]);
			expect(started.sort()).toEqual(["admin", "web"]);

			// Re-running `dev --profile=full --detach --json` reuses the live supervisor without spawning a 2nd one.
			const merge = await spawnCli(root, [
				"dev",
				"--profile=full",
				"--detach",
				"--json",
			]);
			expect(merge.exitCode).toBe(0);
			const mergeDoc = JSON.parse(merge.stdout) as DetachedResultJson;
			expect(mergeDoc.pid).toBe(process.pid);
			expect(mergeDoc.apps.map((app) => app.name).sort()).toEqual([
				"admin",
				"api",
				"web",
			]);
			expect(mergeDoc.notStarted).toEqual([]);
		} finally {
			stop();
		}
	}, 20_000);
});
