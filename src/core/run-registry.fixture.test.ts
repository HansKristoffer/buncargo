import { describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	getRunsPath,
	loadRuns,
	runLivenessAsync,
	runPhase,
} from "./run-registry";
import { useTempHome } from "./test-env.testing";

/**
 * The `runs.json` schema contract, shared with the Swift app.
 *
 * `menubar/fixtures/runs.v2.json` is read by this test and by
 * `menubar/scripts/smoke-test.sh`, which runs the app's `--status` mode against
 * it. A field one side stops writing or starts requiring breaks a test on both,
 * rather than shipping an app that decodes nothing.
 */
const FIXTURES = join(import.meta.dir, "..", "..", "menubar", "fixtures");
const FIXTURE = join(FIXTURES, "runs.v2.json");

useTempHome();

describe("runs.json v2 fixture", () => {
	it("decodes with every field the app relies on", async () => {
		mkdirSync(dirname(getRunsPath()), { recursive: true });
		// The fixture's pids are 1, which neither side reads as a run. This
		// process stands in for them, as the smoke test's shell does.
		const fixture = readFileSync(FIXTURE, "utf8").replaceAll(
			'"pid": 1,',
			`"pid": ${process.pid},`,
		);
		writeFileSync(getRunsPath(), fixture);
		const runs = await loadRuns({ strict: true });
		const alive = await runLivenessAsync(runs);

		expect(runs).toHaveLength(3);
		const run = runs[0];
		expect(run?.projectPrefix).toBe("lullu");
		expect(run?.worktree).toBe("t3code-f003056f");
		expect(run?.branch).toBe("fix-login");
		expect(run?.profile).toBe("local");
		expect(run?.primaryApp).toBe("platform");
		expect(run?.hosts).toEqual({ active: true, tld: "localhost" });
		expect(run?.cli.program).toBe("/bin/echo");
		// Its pid is alive and it records no identity.
		expect(run && alive(run)).toBe(true);

		// Every app state the UI renders differently.
		expect(run?.apps.map((app) => app.status)).toEqual([
			"ready",
			"starting",
			"reused",
			"failed",
		]);
		expect(run?.apps.find((app) => app.name === "jobs")?.kind).toBe("worker");
		expect(run?.apps.find((app) => app.name === "jobs")).not.toHaveProperty(
			"port",
		);
		expect(
			run?.services.find((service) => service.name === "init"),
		).not.toHaveProperty("port");
		// The attached app is the one the app must confirm before stopping.
		expect(run?.apps.find((app) => app.attached)?.name).toBe("api");
		// A reused app has no pid, so the app offers the port-owner path.
		expect(run?.apps.find((app) => app.name === "worker")?.pid).toBeUndefined();
		expect(run?.apps[1]?.publicUrl).toContain("trycloudflare");
		expect(run?.apps[1]?.openUrl).toBe(run?.apps[1]?.publicUrl);
		// The Expo app is the one the app offers a simulator button for.
		expect(run?.apps[1]?.integrations?.expo?.scheme).toBe("lullu");
		// The steps `restart --wait` prints and `wait --step` waits for; a
		// failed one ends that wait.
		expect(run?.apps[1]?.milestones).toEqual([
			{ text: "functions loaded: 122", at: "2026-11-30T12:00:02.500Z" },
			{
				text: "functions rebuild failed (src/index.ts changed): exited with 2",
				at: "2026-11-30T12:01:10.000Z",
				failed: true,
			},
		]);
		// The paths `wait --warmed` waits for.
		expect(run?.apps[0]?.warm).toEqual(["/login", "/dashboard"]);
		// Integration rows and captures, exported env, and the lease an app holds.
		expect(run?.details?.[0]?.label).toBe("Shopify preview");
		expect(run?.captures?.appUrl).toBe("https://example.trycloudflare.com");
		expect(run?.exports).toEqual({
			FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080",
			GCLOUD_PROJECT: "demo-lullu",
		});
		expect(run?.apps[0]?.exclusive).toStartWith("shopify-app:");
		// `stop` waits this long for an app that saves data on its way out.
		expect(run?.apps.find((app) => app.name === "jobs")?.stopGraceMs).toBe(
			60_000,
		);
		// What `stop <app>` stops and waits for besides the app's port, and
		// how a process that nothing stopped exited (`status`: "failed (exit 1)").
		expect(run?.apps[0]?.extraPorts).toEqual([9274, 9275]);
		expect(run?.apps[0]?.stopDescendants).toBe(true);
		expect(run?.apps.find((app) => app.name === "jobs")?.exit).toBe("exit 1");
		// A detached run's idle limit, and a hold taken over from a run
		// whose containers it reused; the app ignores both.
		expect(run?.detached).toBe(true);
		expect(run?.idleLimitMs).toBe(7_200_000);
		expect(run?.lifecycle).toEqual({ state: "live" });
		expect(run?.hold).toEqual({
			kind: "timed",
			ms: 180_000,
			inherited: true,
		});
		// The seed `status` shows; the app ignores it.
		expect(run?.seed).toEqual({
			status: "succeeded",
			command: "bun run seed",
			startedAt: "2026-09-03T08:15:12.000Z",
			durationMs: 8400,
			rerunAfter: ["firebase"],
		});
		// What `wait --seed` waits on before the seed starts; the app ignores it.
		expect(run?.seedPlanned).toBe(true);
		// Tasks get a run button; a description is optional.
		expect(run?.tasks).toEqual([
			{ name: "db:seed", description: "Seed the dev database" },
			{ name: "reindex" },
		]);

		const postgres = run?.services.find(
			(service) => service.name === "postgres",
		);
		expect(postgres?.preset).toBe("postgres");
		expect(postgres?.tablePlusUrl).toContain("tLSMode=0");
		expect(postgres?.container?.runtime).toBe("docker");
		const mailpit = run?.services.find((service) => service.name === "mailpit");
		expect(mailpit?.status).toBe("stopped");
		// What the run's service watch records; the app shows it as failed.
		expect(mailpit?.problem?.state).toBe("stopped");

		// A finished run whose containers are still held. It has to decode, as
		// the sweep is the one reader that wants it, and it must never read
		// as live. `menubar/scripts/smoke-test.sh` asserts the Swift side
		// hides it too, which matters because its pid is alive: only its
		// lifecycle can hide this one.
		const released = runs[1];
		expect(released && runPhase(released, true)).toBe("released");
		expect(released?.hold).toEqual({
			kind: "timed",
			ms: 180_000,
			inherited: false,
		});
		expect(released?.services[0]?.container?.runtime).toBe("docker");
		// What the sweep stops once the checkout's own CLI is gone.
		expect(released?.stacks?.[0]?.composeProject).toBe("lullu-t3code-released");
		expect(released && alive(released)).toBe(false);

		// A crashed run whose pid now belongs to another process (the stand-in,
		// alive): its recorded identity no longer matches. The smoke test
		// asserts the Swift side hides it as the CLI does, from the identity.
		const crashed = runs[2];
		expect(crashed?.processIdentity).toStartWith("v2:");
		expect(crashed?.lifecycle).toEqual({
			state: "lost",
			at: "2026-09-03T08:20:00.000Z",
		});
		expect(crashed && alive(crashed)).toBe(false);
	});
});

/**
 * `menubar/fixtures/runs.v2.lossy.json`, which the app's
 * `RunRegistryTests.swift` decodes too: entries a reader cannot read are
 * dropped one at a time, never the whole list.
 */
describe("runs.json v2 lossy fixture", () => {
	it("drops the entries it cannot read and keeps the rest", async () => {
		mkdirSync(dirname(getRunsPath()), { recursive: true });
		writeFileSync(
			getRunsPath(),
			readFileSync(join(FIXTURES, "runs.v2.lossy.json"), "utf8"),
		);
		const runs = await loadRuns({ strict: true });

		// The app keeps `unknown-status-session` and shows its unknown
		// statuses as starting; the CLI drops an entry with a status it does
		// not know, as it drops one without `apps`. Both drop an entry
		// without a lifecycle and one whose worktree is not a string.
		expect(runs.map((run) => run.sessionId)).toEqual([
			"first-valid-session",
			"last-valid-session",
		]);
	});
});
