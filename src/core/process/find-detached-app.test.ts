import { expect, it } from "bun:test";
import { spawn } from "node:child_process";
import {
	fakeBinary,
	freePorts,
	until,
	useEnv,
	useTempDirs,
} from "../test-env.testing";
import { findDetachedApp } from "./find-detached-app";
import { canBindPort } from "./port-probe";

const tempDir = useTempDirs();
useEnv({ PATH: process.env.PATH });

// A loaded machine's `ps` takes most of a second. Read as "nothing was left
// running", the server was neither supervised nor stopped with its run.
it("finds the server a launcher left even when `ps` is slow to answer", async () => {
	const bin = tempDir("buncargo-slow-ps-");
	const slowGroups = `case "$*" in *pgid=*) sleep 1.2;; esac\nexec /bin/ps "$@"\n`;
	fakeBinary(bin, "ps", slowGroups);
	process.env.PATH = `${bin}:${process.env.PATH}`;

	const [port] = freePorts(1);
	const server = spawn(
		process.execPath,
		["-e", `Bun.serve({ port: ${port}, fetch: () => new Response("ok") })`],
		{ detached: true, stdio: "ignore" },
	);
	try {
		await until(() => !canBindPort(port), {
			what: "the server to listen",
			timeoutMs: 10_000,
		});
		const found = await findDetachedApp(port, process.pid);
		expect(found?.child.pid).toBe(server.pid);
	} finally {
		server.kill("SIGKILL");
	}
}, 20_000);
