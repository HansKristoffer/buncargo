import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { tmpdir } from "node:os";
import {
	loadHostRoutes,
	pidRouteOwners,
	upsertHostRoutes,
} from "../../core/hosts/registry";
import {
	claimOffset,
	offsetClaimHoldsBlock,
	offsetClaimKey,
	readAllOffsetClaims,
	withOffsetClaimsLock,
} from "../../core/offset-claims";
import * as terminate from "../../core/process/terminate";
import { runStopGraceMs } from "../../core/process/terminate";
import { readProcessIdentityAsync } from "../../core/process-identity";
import { recordEvents, runStopRecord } from "../../core/removal-log";
import {
	loadRuns,
	publishRun,
	type RunEntry,
	releaseRun,
} from "../../core/run-registry";
import { DEAD_PID, runEntry } from "../../core/run-registry.testing";
import { useEnv, useTempDirs, useTempHome } from "../../core/test-env.testing";
import { fakeDocker } from "../../docker/fake-docker.testing";
import { runCommand } from "../command-spec";
import { stopCommand, stopTarget } from "./stop";

const handleStop = (args: string[]) => runCommand(stopCommand, args);

/**
 * `HOME` is a temporary directory and the only runtime is a fake `docker`
 * that records its calls, so nothing here reaches the machine's containers.
 * `BUNCARGO_CONTAINER_BINARY` points at the fake too: a runtime probe would
 * find it, which is how a test sees a probe that should not happen.
 */
useTempHome();
const tempDir = useTempDirs();
let root: string;
let docker: ReturnType<typeof fakeDocker>;

beforeEach(() => {
	root = tempDir("buncargo-stop-");
	docker = fakeDocker();
});
afterEach(() => docker.remove());
useEnv(() => ({
	BUNCARGO_CONTAINER_BINARY: docker.binary,
	BUNCARGO_CONTAINER_RUNTIME: "docker",
}));

/** What `stop` printed to one console stream, and its exit code. */
async function capture(stream: "log" | "error", run: () => Promise<number>) {
	const lines: string[] = [];
	const spy = spyOn(console, stream).mockImplementation((line) => {
		lines.push(Bun.stripANSI(String(line)));
	});
	try {
		const code = await run();
		return { code, text: lines.join("\n") };
	} finally {
		spy.mockRestore();
	}
}

const calls = () => docker.calls().map((argv) => argv.join(" "));

function entry(sessionId: string, extra: Partial<RunEntry> = {}): RunEntry {
	return runEntry({
		sessionId,
		projectPrefix: "fixture",
		projectName: "fixture",
		root,
		...extra,
	});
}

/** A run released into the idle hold: its owner has exited, its container waits. */
function held(sessionId: string): RunEntry {
	return entry(sessionId, {
		lifecycle: { state: "released", at: new Date().toISOString() },
		hold: { kind: "timed", ms: 180_000, inherited: false },
		services: [
			{
				name: "db",
				status: "ready",
				container: {
					runtime: "docker",
					binary: docker.binary,
					service: "db",
					name: "fixture-db",
				},
			},
		],
	});
}

/** A live run whose owner is a real process this test spawned. */
async function live(sessionId: string, extra: Partial<RunEntry> = {}) {
	const owner = Bun.spawn(
		[process.execPath, "--eval", "setInterval(() => {}, 1000)"],
		{ stdout: "ignore", stderr: "ignore" },
	);
	const processIdentity = await readProcessIdentityAsync(owner.pid);
	await publishRun(
		entry(sessionId, {
			pid: owner.pid,
			processIdentity,
			detached: true,
			...extra,
		}),
	);
	return owner;
}

describe("buncargo stop --all", () => {
	it("leaves alone a stack in another run's idle hold when the stopped run records no container", async () => {
		await publishRun(held("held"));
		const owner = await live("app-only");
		try {
			expect(
				await handleStop(["--all", "--root", root, "--run", "app-only"]),
			).toBe(0);
			expect(await owner.exited).not.toBeUndefined();
			expect(calls().filter((call) => call.includes("down"))).toEqual([]);
			expect((await loadRuns()).map((run) => run.sessionId)).toContain("held");
		} finally {
			owner.kill("SIGKILL");
		}
	});

	it("keeps the block of a stack still in another run's hold when it downs nothing", async () => {
		// An app-only run's stop downed nothing, yet released the suffixed
		// claim the held run's stack was using.
		withOffsetClaimsLock(() =>
			claimOffset({
				root,
				offset: 300,
				ports: [5732],
				projectName: "fixture",
				suffix: "e2e",
			}),
		);
		await publishRun(held("held"));
		const owner = await live("app-only");
		try {
			expect(
				await handleStop(["--all", "--root", root, "--run", "app-only"]),
			).toBe(0);
			expect(Object.keys(readAllOffsetClaims())).toEqual([
				offsetClaimKey(root, "e2e"),
			]);
		} finally {
			owner.kill("SIGKILL");
		}
	});

	it("takes down the containers a released run left in the idle hold, retires its entry and gives back its block", async () => {
		withOffsetClaimsLock(() =>
			claimOffset({
				root,
				offset: 300,
				ports: [5732],
				projectName: "fixture",
				suffix: "e2e",
			}),
		);
		await publishRun(held("held"));
		expect(await handleStop(["--all", "--root", root])).toBe(0);
		expect(calls()).toContain("compose -p fixture down");
		expect(await loadRuns()).toEqual([]);
		// The claim stays without its block, naming the project its volumes
		// belong to.
		const claim = readAllOffsetClaims()[offsetClaimKey(root, "e2e")];
		expect(claim?.projectName).toBe("fixture");
		expect(claim && offsetClaimHoldsBlock(claim)).toBe(false);
	});

	it("takes down a live run's containers and its project's released runs together", async () => {
		await publishRun(held("held"));
		const owner = await live("dev", { services: held("dev").services });
		try {
			expect(await handleStop(["--all", "--root", root])).toBe(0);
			expect(await owner.exited).not.toBeUndefined();
			expect(calls()).toContain("compose -p fixture down");
			expect(await loadRuns()).toEqual([]);
		} finally {
			owner.kill("SIGKILL");
		}
	});

	it("leaves a run in another terminal, and what its project holds, without confirmation", async () => {
		await publishRun(held("held"));
		const owner = await live("dev", {
			detached: false,
			services: held("dev").services,
		});
		try {
			expect(await handleStop(["--all", "--root", root])).toBe(3);
			expect(owner.exitCode).toBeNull();
			expect(calls().filter((call) => call.includes("down"))).toEqual([]);
			expect((await loadRuns()).map((run) => run.sessionId).sort()).toEqual([
				"dev",
				"held",
			]);
		} finally {
			owner.kill("SIGKILL");
		}
	});

	// 3 means "left running on purpose"; a runtime that failed the teardown
	// is no refusal to force past.
	it("exits 1 when the teardown fails, keeping the entry for another try", async () => {
		docker.setReplies({ "compose down": { exitCode: 1 } });
		await publishRun(held("held"));
		expect(await handleStop(["--all", "--root", root])).toBe(1);
		expect((await loadRuns()).map((run) => run.sessionId)).toEqual(["held"]);
	});

	it("succeeds and says so when the checkout has no run at all", async () => {
		const printed = await capture("log", () =>
			handleStop(["--all", "--root", root]),
		);
		expect(printed.code).toBe(0);
		expect(printed.text).toContain("Nothing running for this checkout");
	});

	it("treats a run that ended between the read and the signal as stopped, and takes down what it left", async () => {
		const owner = await live("dev", { services: held("dev").services });
		// The run exits on its own and releases into the hold just before the
		// signal would reach it.
		const signal = spyOn(terminate, "terminateProcessGroup").mockImplementation(
			async () => {
				owner.kill("SIGKILL");
				await owner.exited;
				await releaseRun("dev");
				return false;
			},
		);
		try {
			expect(await handleStop(["--all", "--root", root])).toBe(0);
			expect(calls()).toContain("compose -p fixture down");
			expect(await loadRuns()).toEqual([]);
		} finally {
			signal.mockRestore();
			owner.kill("SIGKILL");
		}
	});

	it("removes the checkout's service routes, and no other checkout's", async () => {
		await upsertHostRoutes(
			[
				{
					hostname: "typesense.fixture.localhost",
					port: 8108,
					kind: "service",
					name: "typesense",
					root,
				},
				{
					hostname: "typesense.other.localhost",
					port: 9108,
					kind: "service",
					name: "typesense",
					root: tmpdir(),
				},
			],
			{ owners: pidRouteOwners },
		);
		await publishRun(held("held"));
		expect(await handleStop(["--all", "--root", root])).toBe(0);
		expect((await loadHostRoutes()).map((route) => route.hostname)).toEqual([
			"typesense.other.localhost",
		]);
	});
});

describe("buncargo stop with no target", () => {
	// Agents and project docs write a bare `buncargo stop` meaning "stop my
	// run"; it used to fail with "Name at least one app or service".
	it("stops this checkout's detached run, containers included", async () => {
		const owner = await live("dev", { services: held("dev").services });
		try {
			expect(await handleStop(["--root", root])).toBe(0);
			expect(await owner.exited).not.toBeUndefined();
			expect(calls()).toContain("compose -p fixture down");
			expect(await loadRuns()).toEqual([]);
		} finally {
			owner.kill("SIGKILL");
		}
	});

	it("leaves a run in another terminal running without a terminal to ask in", async () => {
		const owner = await live("dev", {
			detached: false,
			services: held("dev").services,
		});
		try {
			expect(await handleStop(["--root", root])).toBe(3);
			expect(owner.exitCode).toBeNull();
			expect(calls().filter((call) => call.includes("down"))).toEqual([]);
		} finally {
			owner.kill("SIGKILL");
		}
	});
});

describe("buncargo stop after the watchdog stopped the run", () => {
	it("says why the run is gone", async () => {
		await recordEvents([
			runStopRecord(entry("idle", { detached: true }), {
				at: new Date().toISOString(),
				reason: "idle",
				detail: "idle for 2h 0m",
			}),
		]);
		const printed = await capture("log", () => handleStop(["--root", root]));
		expect(printed.code).toBe(0);
		expect(printed.text).toContain(
			`buncargo's watchdog stopped fixture's detached run (pid ${DEAD_PID})`,
		);
		expect(printed.text).toContain("idle for 2h 0m");
	});
});

describe("runStopGraceMs", () => {
	it("gives a run its own teardown time on top of its slowest app", () => {
		// 5 s of its own, 3 s for survivors, 2 s for ports to come free.
		expect(runStopGraceMs({ apps: [] })).toBe(10_000);
		expect(
			runStopGraceMs({
				apps: [
					{ name: "web", status: "ready" },
					{ name: "firebase", status: "ready", stopGraceMs: 60_000 },
				],
			}),
		).toBe(70_000);
	});
});

describe("stopping an app the run records no process for", () => {
	for (const [status, code, stops] of [
		["starting", 3, false],
		["failed", 0, false],
		["reused", 0, true],
		// A reused app's row once its server passed the check.
		["ready", 0, true],
	] as const) {
		it(`${stops ? "stops" : "leaves"} the port's holder with --force when the app is ${status}`, async () => {
			const server = Bun.spawn(
				[
					process.execPath,
					"--eval",
					"console.log(Bun.serve({ port: 0, fetch: () => new Response() }).port)",
				],
				{ stdout: "pipe", stderr: "ignore" },
			);
			try {
				const { value } = await server.stdout.getReader().read();
				const port = Number(new TextDecoder().decode(value));
				const run = entry("dev", { apps: [{ name: "api", status, port }] });

				expect(await stopTarget(run, "api", true)).toBe(code);
				if (stops) await server.exited;
				else expect((await fetch(`http://localhost:${port}`)).ok).toBe(true);
			} finally {
				server.kill("SIGKILL");
			}
		});
	}
});

describe("buncargo stop --json", () => {
	it("prints StopJson for empty, stopped, refused, and not-found outcomes", async () => {
		const empty = await capture("log", () =>
			handleStop(["--root", root, "--json"]),
		);
		expect(empty.code).toBe(0);
		expect(JSON.parse(empty.text)).toEqual({
			version: 1,
			exitCode: 0,
			root,
			stopped: [],
			alreadyStopped: [],
			refused: [],
			notFound: [],
			failed: [],
			warnings: [],
		});

		const missing = await capture("log", () =>
			handleStop(["nope", "--root", root, "--json"]),
		);
		expect(missing.code).toBe(2);
		expect(JSON.parse(missing.text)).toMatchObject({
			version: 1,
			exitCode: 2,
			notFound: ["nope"],
		});

		const owner = await live("dev", {
			detached: false,
			services: held("dev").services,
		});
		try {
			const refused = await capture("log", () =>
				handleStop(["--root", root, "--json"]),
			);
			expect(refused.code).toBe(3);
			expect(JSON.parse(refused.text)).toMatchObject({
				version: 1,
				exitCode: 3,
				refused: [{ target: "fixture" }],
			});

			const forced = await capture("log", () =>
				handleStop(["--root", root, "--force", "--json"]),
			);
			expect(forced.code).toBe(0);
			expect(JSON.parse(forced.text)).toMatchObject({
				version: 1,
				exitCode: 0,
				stopped: ["fixture"],
			});
		} finally {
			owner.kill("SIGKILL");
		}
	});
});
