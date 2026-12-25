import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { until, useTempDirs } from "../test-env.testing";
import { CHILD_GUARD } from "./child-guard";
import { isProcessAlive } from "./lifecycle";

const tempDir = useTempDirs();

test("a lost parent pipe terminates the userspace daemon even when it ignores SIGTERM", async () => {
	const dir = tempDir("bc-guard-");
	const pidfile = join(dir, "pid");
	const script = join(dir, "daemon.js");
	await writeFile(
		script,
		`require("node:fs").writeFileSync(${JSON.stringify(pidfile)},String(process.pid));process.on("SIGTERM",()=>{});setInterval(()=>{},1000);`,
	);
	const guard = spawn(
		process.execPath,
		["-e", CHILD_GUARD, "--", dir, "ignore", process.execPath, script],
		{ stdio: ["pipe", "ignore", "ignore"] },
	);
	const exited = new Promise<void>((resolve) =>
		guard.once("exit", () => resolve()),
	);
	let pid: number | undefined;
	try {
		await until(() => existsSync(pidfile), { what: "the daemon's pid file" });
		pid = Number(await readFile(pidfile, "utf8"));
		expect(isProcessAlive(pid)).toBe(true);
		guard.stdin.end();
		await exited;
		expect(isProcessAlive(pid)).toBe(false);
		expect(existsSync(dir)).toBe(false);
	} finally {
		guard.kill("SIGKILL");
		if (pid && isProcessAlive(pid)) {
			process.kill(pid, "SIGKILL");
		}
	}
}, 10000);
