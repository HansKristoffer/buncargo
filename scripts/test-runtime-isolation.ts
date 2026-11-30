/** Unit tests must not depend on or mutate the developer's container daemons or state. */
import { afterAll } from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { readProcessIdentity } from "../src/core/process-identity";
import { removeTempDir } from "../src/core/test-env.testing";
import { stopWatchdog } from "../src/core/watchdog.testing";

/**
 * The opt-in suites that run against the real machine on purpose
 * (docs/testing.md). They read the real home (a cached mkcert, a CLI's login)
 * and move `HOME` themselves where they write state.
 */
const REAL_MACHINE_SUITES = [
	"BUNCARGO_TEST_APPLE_CONTAINER",
	"BUNCARGO_TEST_CLOUDFLARED_SMOKE",
	"BUNCARGO_TEST_FRP",
	"BUNCARGO_TEST_HOSTS",
	"BUNCARGO_TEST_HOSTS_SOAK",
	"BUNCARGO_TEST_PROXY_IDLE",
	"BUNCARGO_TEST_SHOPIFY_CLI",
] as const;

// A shell's flags (`BUNCARGO_HOSTS=0`, `BUNCARGO_URL_HOST`, …) change what
// the code under test does, so the run starts with none of them. Only the
// `BUNCARGO_TEST_*` opt-ins pass through.
for (const name of Object.keys(process.env)) {
	if (name.startsWith("BUNCARGO_") && !name.startsWith("BUNCARGO_TEST_")) {
		delete process.env[name];
	}
}

// Bun 1.4 gives a `Bun.spawn` without `env` the environment the process
// started with, not `process.env`: the child would see the real HOME, the real
// `docker` on PATH and the flags deleted above. Default it to `process.env`,
// as Node's child_process does, so every isolation below reaches children.
type SpawnOptions = { env?: Record<string, string | undefined> };
function withEnv<A extends unknown[]>(args: A): A {
	const [first, second] = args as unknown as [unknown, SpawnOptions?];
	if (Array.isArray(first)) {
		return [first, { ...second, env: second?.env ?? process.env }] as never;
	}
	const options = first as SpawnOptions;
	return [{ ...options, env: options.env ?? process.env }] as never;
}

const realSpawn = Bun.spawn;
const realSpawnSync = Bun.spawnSync;
Bun.spawn = ((...args: Parameters<typeof Bun.spawn>) =>
	realSpawn(...withEnv(args))) as typeof Bun.spawn;
Bun.spawnSync = ((...args: Parameters<typeof Bun.spawnSync>) =>
	realSpawnSync(...withEnv(args))) as typeof Bun.spawnSync;

// A test's `gc` looks for checkouts' temp folders in an empty folder of its
// own, never the real `/tmp`, where a deleted real checkout's would go.
const tempParents = mkdtempSync(join(tmpdir(), "buncargo-test-temp-parents-"));
process.env.BUNCARGO_TEMP_PARENTS = tempParents;
afterAll(() => rmSync(tempParents, { recursive: true, force: true }));

// Every watchdog a test starts, under any HOME, exits once this run has
// ended: a temporary HOME alone does not keep a sweep off the machine's
// container daemon.
process.env.BUNCARGO_WATCHDOG_PARENT = `${process.pid}:${readProcessIdentity(process.pid) ?? ""}`;

// The whole run gets a temporary home, so a test that forgets to move HOME
// writes there rather than to the developer's `~/.buncargo`. A test that sets
// its own HOME still can.
if (!REAL_MACHINE_SUITES.some((name) => process.env[name])) {
	const realHome = process.env.HOME;
	const home = mkdtempSync(join(tmpdir(), "buncargo-test-home-"));
	process.env.HOME = home;

	afterAll(async () => {
		await stopWatchdog();
		// Bun writes its transpiler cache under HOME as it exits, after this.
		process.env.HOME = realHome;
		removeTempDir(home);
	});
}

// The explicitly enabled Apple integration exercises the real installed runtime.
// Docker integration runs as a separate script, outside this test preload.
if (
	!process.env.BUNCARGO_TEST_APPLE_CONTAINER &&
	process.platform !== "win32"
) {
	const directory = mkdtempSync(join(tmpdir(), "buncargo-test-runtimes-"));
	// `tailscale` too: a serve entry is machine state that outlives the test
	// run, and the tests inject their own CLI.
	// `docker` says what the real one says with no daemon: only Docker's own
	// "cannot connect" reads as down, and a silent failure as a daemon that
	// may be running.
	const stubs = {
		docker:
			'echo "Cannot connect to the Docker daemon at unix:///nonexistent/buncargo-test.sock. Is the docker daemon running?" >&2\n',
		container: "",
		tailscale: "",
	};
	for (const [name, say] of Object.entries(stubs)) {
		const path = join(directory, name);
		writeFileSync(path, `#!/bin/sh\n${say}exit 1\n`, { mode: 0o700 });
		chmodSync(path, 0o700);
	}

	process.env.PATH = `${directory}${delimiter}${process.env.PATH ?? ""}`;
	// A global `afterAll`: Bun runs no `exit` handler of a test preload.
	afterAll(() => rmSync(directory, { recursive: true, force: true }));

	// The stubs go when the run ends, but a watchdog a test's run
	// started may outlive it, with an isolated HOME whose registry names no
	// stack, and then find the real `docker` further down PATH. A dead
	// DOCKER_HOST outlives the stubs; with the tailnet directory off, such a
	// watchdog has nothing to serve and exits.
	process.env.DOCKER_HOST = "unix:///nonexistent/buncargo-test.sock";
	delete process.env.DOCKER_CONTEXT;
	process.env.BUNCARGO_TAILNET_DIRECTORY = "0";
}

// A test that starts the Firebase integration made a `bcfb-*` folder straight
// in the system temp folder, named after a checkout the test then deleted:
// 426 had piled up on one machine, and with an owner marker they are what the
// real `gc` acts on. At the end, remove those this run touched whose marker
// names only checkouts that are gone. A live or real checkout keeps its root,
// so its folder stays; a folder with no marker is left alone.
const runStartedMs = Date.now();
afterAll(() => {
	for (const parent of new Set([tmpdir(), "/tmp"])) {
		let names: string[] = [];
		try {
			names = readdirSync(parent);
		} catch {
			continue;
		}
		for (const name of names) {
			if (!name.startsWith("bcfb-")) continue;
			const folder = join(parent, name);
			try {
				const stats = lstatSync(folder);
				if (!stats.isDirectory() || stats.mtimeMs < runStartedMs - 1000) {
					continue;
				}
				const marker = JSON.parse(
					readFileSync(join(folder, ".buncargo-owner.json"), "utf8"),
				) as { roots?: unknown };
				const roots = Array.isArray(marker.roots) ? marker.roots : [];
				const gone =
					roots.length > 0 &&
					roots.every((root) => typeof root === "string" && !existsSync(root));
				// `rm` unlinks the `project` link inside; it never follows it.
				if (gone) rmSync(folder, { recursive: true, force: true });
			} catch {
				// No marker, or gone already: not this run's to remove.
			}
		}
	}
});
