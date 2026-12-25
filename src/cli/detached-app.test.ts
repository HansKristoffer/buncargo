import { expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { signalProcessTree } from "../core/process/signal-tree";
import { envWith, until, useTempDirs } from "../core/test-env.testing";
import { standInForWatchdog } from "../core/watchdog.testing";
import { CLI, spawnCli } from "./cli.testing";

const tempDir = useTempDirs();

for (const stop of ["command", "SIGINT"] as const) {
	it(`publishes a detached app as ready and cleans it up through ${stop}`, async () => {
		const root = tempDir("buncargo-detached-cli-");
		await Bun.write(
			join(root, "package.json"),
			JSON.stringify({ name: "detached-test", private: true }),
		);
		const probe = Bun.serve({ port: 0, fetch: () => new Response("ok") });
		const port = Number(probe.port);
		probe.stop(true);

		const marker = join(root, "child.pid");
		const env = {
			HOME: root,
			CI: "1",
			BUNCARGO_PORT_OFFSET: "0",
			BUNCARGO_HOSTS: "0",
			DOCKER_HOST: "unix:///nonexistent-buncargo-test.sock",
		};
		await Bun.write(
			join(root, "child.ts"),
			`Bun.serve({port: Number(process.env.PORT), fetch: () => new Response("ok")}); await Bun.write(${JSON.stringify(marker)}, String(process.pid));`,
		);
		await Bun.write(
			join(root, "parent.ts"),
			`import {spawn} from "node:child_process"; const child = spawn(process.execPath, ["child.ts"], {detached: true, stdio: "ignore"}); child.unref(); while (!(await Bun.file(${JSON.stringify(marker)}).exists())) await Bun.sleep(10);`,
		);
		await Bun.write(
			join(root, "dev.config.ts"),
			`export default ${JSON.stringify({ projectPrefix: "detached-test", services: {}, apps: { app: { port, devCommand: `${process.execPath} parent.ts`, requiredServices: [] } }, options: { worktreeIsolation: false, hosts: false } })};`,
		);

		await standInForWatchdog(root);

		const child = Bun.spawn([...CLI, "dev", "--no-hosts"], {
			cwd: root,
			env: envWith(env),
			stdout: "pipe",
			stderr: "pipe",
		});
		const output = new Response(child.stdout).text();
		const errors = new Response(child.stderr).text();
		let detachedPid: number | undefined;

		try {
			await until(
				async () => {
					if (await Bun.file(marker).exists()) {
						detachedPid = Number(await Bun.file(marker).text());
					}
					// A fresh read each time: a `Bun.file` stat taken before the run
					// renames a newer registry into place reads that one cut short.
					const registry = await readFile(
						join(root, ".buncargo", "runs.json"),
						"utf8",
					)
						.then(JSON.parse)
						.catch(() => undefined);
					const app = registry?.runs?.[0]?.apps?.[0];
					if (app?.pid === detachedPid && app?.status === "ready") return true;
					if (child.exitCode !== null) {
						throw new Error((await output) + (await errors));
					}
					return false;
				},
				{ what: "the detached app to be ready", timeoutMs: 10_000 },
			);

			const runs = await spawnCli(root, ["runs", "--json"], { env });
			const listedRun = JSON.parse(runs.stdout).runs[0];
			const listed = listedRun.apps[0];
			expect(runs.exitCode).toBe(0);
			expect(listed.pid).toBe(detachedPid);
			expect(listed.status).toBe("ready");
			expect(listed.processIdentity).toStartWith("v2:");

			if (stop === "command") {
				const stopped = await spawnCli(
					root,
					["stop", "app", "--root", listedRun.root],
					{ env },
				);
				expect(stopped.exitCode).toBe(0);
			} else {
				child.kill("SIGINT");
			}

			await Promise.race([
				child.exited,
				Bun.sleep(10000).then(() => {
					throw new Error("Run did not stop");
				}),
			]);
			await expect(fetch(`http://localhost:${port}`)).rejects.toThrow();
			expect((await output) + (await errors)).toContain(
				"the app detached from buncargo; it will be stopped with the run",
			);
		} finally {
			child.kill("SIGTERM");
			await child.exited;
			if (detachedPid) {
				try {
					signalProcessTree(detachedPid, "SIGKILL");
				} catch {}
			}
		}
	}, 25000);
}
