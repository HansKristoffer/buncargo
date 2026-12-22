import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { Clock } from "../clock";
import { type DescendantDeps, Descendants } from "./descendants";
import { isProcessAlive } from "./lifecycle";
import { terminateOwnedProcess } from "./terminate";

/**
 * An app the way the Firebase CLI is one: it starts a server `detached`, in
 * a process group of its own, prints its pid, and exits on SIGTERM without
 * stopping it.
 */
async function appWithDetachedServer() {
	const script = `
		const { spawn } = require("node:child_process");
		const server = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
		server.unref();
		console.log(server.pid);
		process.on("SIGTERM", () => process.exit(0));
		setInterval(() => {}, 1000);
	`;
	const app = spawn(process.execPath, ["-e", script], {
		detached: true,
		stdio: ["ignore", "pipe", "inherit"],
	});
	const lines = createInterface({ input: app.stdout });
	const { value: pid } = await lines[Symbol.asyncIterator]().next();
	lines.close();
	return { app, server: Number(pid) };
}

function killQuietly(pid: number): void {
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// Gone already.
	}
}

describe("terminateOwnedProcess with descendants", () => {
	it("stops what the app started in a group of its own", async () => {
		const { app, server } = await appWithDetachedServer();
		try {
			expect(isProcessAlive(server)).toBe(true);
			await terminateOwnedProcess(app, 2000, { descendants: true });
			expect(isProcessAlive(server)).toBe(false);
		} finally {
			killQuietly(server);
		}
	});

	it("leaves it running without the option, as before", async () => {
		const { app, server } = await appWithDetachedServer();
		try {
			await terminateOwnedProcess(app, 2000);
			expect(isProcessAlive(server)).toBe(true);
		} finally {
			killQuietly(server);
		}
	});
});

/** A clock that jumps ahead instead of waiting. */
function steppedClock(): Clock {
	let at = 0;
	return {
		now: () => at,
		setTimer(fire, ms) {
			at += ms;
			queueMicrotask(fire);
			return () => {};
		},
	};
}

describe("Descendants", () => {
	/** A process table the test edits, and the signals sent into it. */
	function table(initial: Record<number, string>) {
		const identities = new Map(
			Object.entries(initial).map(([pid, id]) => [Number(pid), id]),
		);
		const sent: string[] = [];
		const deps: DescendantDeps = {
			tree: (root) => [root, ...identities.keys()],
			identities: async (pids) =>
				new Map(
					pids.flatMap((pid) => {
						const id = identities.get(pid);
						return id === undefined ? [] : [[pid, id] as const];
					}),
				),
			alive: (pid) => identities.has(pid),
			kill: (pid, signal) => {
				sent.push(`${signal} ${pid}`);
				identities.delete(pid);
			},
			clock: steppedClock(),
		};
		return { identities, sent, deps };
	}

	it("never signals a pid that now names another process", async () => {
		const { identities, sent, deps } = table({ 11: "jvm-a", 12: "jvm-b" });
		const descendants = new Descendants(10, deps);
		await descendants.record();

		// 12 exited and its pid went to something else.
		identities.set(12, "unrelated");
		await descendants.stopSurvivors();

		expect(sent).toEqual(["SIGTERM 11"]);
		expect(identities.get(12)).toBe("unrelated");
	});

	it("kills what is still there after the grace", async () => {
		const { identities, sent, deps } = table({ 11: "jvm" });
		const stubborn: DescendantDeps = {
			...deps,
			kill: (pid, signal) => {
				sent.push(`${signal} ${pid}`);
				if (signal === "SIGKILL") identities.delete(pid);
			},
		};
		const descendants = new Descendants(10, stubborn);
		await descendants.record();

		await descendants.stopSurvivors();
		expect(sent).toEqual(["SIGTERM 11", "SIGKILL 11"]);
	});

	it("returns once a killed survivor is gone, not when the signal is sent", async () => {
		const { identities, sent, deps } = table({ 11: "jvm" });
		// A killed process lingers (and holds its ports) until it is reaped.
		let killedFor = 0;
		const lingering: DescendantDeps = {
			...deps,
			kill: (pid, signal) => {
				sent.push(`${signal} ${pid}`);
				if (signal === "SIGKILL") killedFor = 3;
			},
			alive: (pid) => identities.has(pid),
			clock: {
				now: deps.clock.now,
				setTimer(fire, ms) {
					if (killedFor > 0 && --killedFor === 0) identities.delete(11);
					return deps.clock.setTimer(fire, ms);
				},
			},
		};
		const descendants = new Descendants(10, lingering);
		await descendants.record();

		await descendants.stopSurvivors();
		expect(sent).toEqual(["SIGTERM 11", "SIGKILL 11"]);
		expect(identities.has(11)).toBe(false);
	});
});
