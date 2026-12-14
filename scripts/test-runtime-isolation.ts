/** Unit tests must not depend on or mutate the developer's container daemons or state. */
import { afterAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { readProcessIdentity } from "../src/core/process-identity";
import {
	fakeBinary,
	optedIn,
	REAL_MACHINE_SUITES,
	removeTempDir,
} from "../src/core/test-env.testing";
import { stopWatchdog } from "../src/core/watchdog.testing";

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

// Every watchdog a test starts, under any HOME, exits once this run has
// ended: a temporary HOME alone does not keep a sweep off the machine's
// container daemon.
process.env.BUNCARGO_WATCHDOG_PARENT = `${process.pid}:${readProcessIdentity(process.pid) ?? ""}`;

const basePath = process.env.PATH ?? "";
const realHome = REAL_MACHINE_SUITES.some((name) => optedIn(name));
const stubRuntimes =
	!optedIn("BUNCARGO_TEST_APPLE_CONTAINER") && process.platform !== "win32";

function stubRuntimeCommands() {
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
		fakeBinary(directory, name, `${say}exit 1\n`);
	}

	process.env.PATH = `${directory}${delimiter}${basePath}`;
	// The stubs go when the run ends, but a watchdog a test's run
	// started may outlive it, with an isolated HOME whose registry names no
	// stack, and then find the real `docker` further down PATH. A dead
	// DOCKER_HOST outlives the stubs; with the tailnet directory off, such a
	// watchdog has nothing to serve and exits.
	process.env.DOCKER_HOST = "unix:///nonexistent/buncargo-test.sock";
	delete process.env.DOCKER_CONTEXT;
	process.env.BUNCARGO_TAILNET_DIRECTORY = "0";
	return directory;
}

function isolate() {
	// A test's `gc` looks for checkouts' temp folders in an empty folder of its
	// own, never the real `/tmp`, where a deleted real checkout's would go; and
	// the Firebase integration makes its `bcfb-*` folder there too, which the
	// run removes. Straight in `/tmp`, 426 had piled up on one machine.
	// Under `/tmp`, not macOS's long `/var/folders/…/T`: a Functions emulator
	// socket inside must stay under 104 bytes.
	const tempParents = mkdtempSync(
		join(process.platform === "win32" ? tmpdir() : "/tmp", "bc-test-tmp-"),
	);
	process.env.BUNCARGO_TEMP_PARENTS = tempParents;
	const home = realHome
		? undefined
		: mkdtempSync(join(tmpdir(), "buncargo-test-home-"));
	if (home) process.env.HOME = home;
	const stubs = stubRuntimes ? stubRuntimeCommands() : undefined;

	return async () => {
		try {
			if (home) {
				// Only the watchdog of the HOME we created may be stopped.
				process.env.HOME = home;
				await stopWatchdog();
			}
		} finally {
			removeTempDir(tempParents);
			if (home) removeTempDir(home);
			if (stubs) removeTempDir(stubs);
		}
	};
}

// Bun runs no exit hook for a test preload. With --rerun-each it runs
// afterAll after each pass of the last file but loads this preload only once.
// A test can use HOME or PATH at import time, before even a beforeAll hook.
// Watch for another entry point only once the initial run has finished.
let cleanup: ReturnType<typeof isolate> | undefined = isolate();
let watching = false;
afterAll(async () => {
	await cleanup?.();
	cleanup = undefined;
	if (watching) return;
	watching = true;
	Bun.plugin({
		name: "buncargo-test-isolation",
		setup(build) {
			build.onResolve({ filter: /.*/ }, ({ importer }) => {
				if (importer === "") cleanup ??= isolate();
				return undefined;
			});
		},
	});
});
