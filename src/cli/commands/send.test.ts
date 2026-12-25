import { beforeAll, expect, it, spyOn } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { RunOutput } from "../../core/process/run-output";
import { publishRun } from "../../core/run-registry";
import { ownRunEntry } from "../../core/run-registry.testing";
import { useTempDirs, useTempHome, withEnv } from "../../core/test-env.testing";
import { runCommand } from "../command-spec";
import { sendRefusal } from "../dev-output";
import { watchSendRequests } from "../restart-requests";
import { SEND_EXIT, sendCommand } from "./send";

// The registry lives under HOME: each test's own.
useTempHome();
const tempDir = useTempDirs("all");
let dir: string;

beforeAll(() => {
	dir = tempDir("buncargo-send-");
});

// `send` exited 0 whatever became of the keys; an agent was told they were
// pressed when the app had no terminal to read them.
it("exits by what became of the keys", async () => {
	const root = join(dir, "checkout");
	mkdirSync(root);
	await publishRun({
		...ownRunEntry({
			sessionId: "send-run",
			projectPrefix: "send",
			projectName: "send",
			root,
		}),
		apps: [
			{ name: "expo", kind: "worker", pid: process.pid, status: "ready" },
			{ name: "api", kind: "worker", pid: process.pid, status: "ready" },
			{ name: "web", kind: "worker", pid: process.pid, status: "stopped" },
		],
	});
	// The run's side, as `dev` answers: only expo has a terminal.
	const output = new RunOutput({ terminals: "pipe" });
	const typed: string[] = [];
	output.screen("expo").input = (text) => {
		typed.push(text);
	};
	const stop = watchSendRequests(root, "send-run", (app, text) => {
		const refusal = sendRefusal(output, app);
		if (refusal === undefined) output.screens.get(app)?.input(text);
		return refusal;
	});
	const send = (...args: string[]) =>
		runCommand(sendCommand, [...args, `--root=${root}`]);
	try {
		expect(await send("expo", "i")).toBe(SEND_EXIT.ok);
		expect(typed).toEqual(["i"]);
		expect(await send("api", "i")).toBe(SEND_EXIT.refused);
		expect(await send("web", "i")).toBe(SEND_EXIT.refused);
		expect(await send("nope", "i")).toBe(SEND_EXIT.notFound);
		expect(typed).toEqual(["i"]);
	} finally {
		stop();
	}
});

// A wrapper's users have no `buncargo` on PATH to run the hint with.
it("names the wrapper CLI in its hints", async () => {
	const printed: string[] = [];
	const error = spyOn(console, "error").mockImplementation((line) => {
		printed.push(Bun.stripANSI(String(line)));
	});
	try {
		await withEnv({ BUNCARGO_CLI_NAME: "acme-dev" }, () =>
			runCommand(sendCommand, ["nope", "i", `--root=${dir}`]),
		);
	} finally {
		error.mockRestore();
	}
	expect(printed).toContain("   `acme-dev runs` shows what is active.");
});
