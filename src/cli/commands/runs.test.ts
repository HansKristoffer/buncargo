import { afterEach, expect, it, spyOn } from "bun:test";
import { rmSync } from "node:fs";
import { readProcessIdentity } from "../../core/process-identity";
import { getRunsPath, publishRun } from "../../core/run-registry";
import { runEntry } from "../../core/run-registry.testing";
import { withEnv } from "../../core/test-env.testing";
import { DETACHED_IDLE_LIMIT_MS } from "../../core/watchdog-constants";
import { runCommand } from "../command-spec";
import { runsCommand } from "./runs";

// The test preload gives the run a temporary HOME, so this is not the real registry.
afterEach(() => rmSync(getRunsPath(), { force: true }));

it("prints the RunsJson document, saying when a detached run stops if nothing uses it", async () => {
	const startedAt = new Date(Date.now() - 60_000).toISOString();
	await publishRun(
		runEntry({
			sessionId: "detached",
			root: "/nowhere/demo",
			pid: process.pid,
			processIdentity: readProcessIdentity(process.pid),
			startedAt,
			updatedAt: startedAt,
			detached: true,
			idleLimitMs: DETACHED_IDLE_LIMIT_MS,
		}),
	);
	const printed: string[] = [];
	const log = spyOn(console, "log").mockImplementation((line) => {
		printed.push(String(line));
	});
	try {
		await runCommand(runsCommand, ["--json"]);
	} finally {
		log.mockRestore();
	}
	const { runs } = JSON.parse(printed.join("\n"));
	expect(runs[0].idleStopsAt).toBe(
		new Date(Date.parse(startedAt) + DETACHED_IDLE_LIMIT_MS).toISOString(),
	);
});

// A wrapper's users have no `buncargo` on PATH to open the simulator with.
it("names the wrapper CLI in an Expo app's simulator command", async () => {
	await publishRun(
		runEntry({
			sessionId: "expo",
			root: "/nowhere/demo",
			pid: process.pid,
			processIdentity: readProcessIdentity(process.pid),
			apps: [
				{
					name: "mobile",
					kind: "worker",
					status: "ready",
					integrations: { expo: {} },
				},
			],
		}),
	);
	const printed: string[] = [];
	const log = spyOn(console, "log").mockImplementation((line) => {
		printed.push(String(line));
	});
	try {
		await withEnv({ BUNCARGO_CLI_NAME: "acme-dev" }, () =>
			runCommand(runsCommand, []),
		);
	} finally {
		log.mockRestore();
	}
	expect(printed).toContain("      simulator: acme-dev expo sim mobile");
});
