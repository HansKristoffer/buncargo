import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnCli } from "../cli/cli.testing";
import { isProcessAlive } from "../core/process/lifecycle";
import {
	envWith,
	freePorts,
	NOT_CI,
	until,
	useEnv,
	useTempDirs,
	useTempHome,
} from "../core/test-env.testing";
import type { AnyApps, AnyServices, DevConfig } from "../types";
import { createDevEnvironment } from "./create-dev-environment";
import { SeedFailedError } from "./seed-startup";

useTempHome();
useEnv({ BUNCARGO_PORT_OFFSET: "0" });

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) {
		await fn();
	}
});

// After the cleanups above: the runs end before their checkouts go.
const tempDir = useTempDirs();

/**
 * Write a mock emulator server that prints `EMULATOR_READY` once listening,
 * accepts POST /seed to record seeded state, serves GET /state, and traps
 * SIGTERM to write an export marker before exiting (modeling Firebase's
 * `--export-on-exit` + `stopGraceMs`).
 */
function writeEmulatorScript(dir: string, exportMarker: string): string {
	const path = join(dir, "emulator.ts");
	writeFileSync(
		path,
		`import { writeFileSync } from "node:fs";
const port = Number(process.env.PORT);
let seeded = false;
const server = Bun.serve({
	port,
	hostname: "127.0.0.1",
	fetch(req) {
		const url = new URL(req.url);
		if (url.pathname === "/seed" && req.method === "POST") {
			seeded = true;
			return new Response("seeded");
		}
		if (url.pathname === "/state") {
			return new Response(seeded ? "seeded" : "empty");
		}
		return new Response("ok");
	},
});
console.log("EMULATOR_READY");
const onTerm = () => {
	writeFileSync(${JSON.stringify(exportMarker)}, seeded ? "exported-seeded" : "exported-empty");
	server.stop(true);
	process.exit(0);
};
process.on("SIGTERM", onTerm);
process.on("SIGINT", onTerm);
`,
	);
	return path;
}

/** Write a mock dependent app that queries the emulator's /state on startup. */
function writeAppScript(dir: string, bootFile: string): string {
	const path = join(dir, "app.ts");
	writeFileSync(
		path,
		`import { writeFileSync } from "node:fs";
const port = Number(process.env.PORT);
const emuUrl = process.env.EMULATOR_URL;
const state = await (await fetch(emuUrl + "/state")).text();
writeFileSync(${JSON.stringify(bootFile)}, state);
Bun.serve({
	port,
	hostname: "127.0.0.1",
	fetch() {
		return new Response(state);
	},
});
`,
	);
	return path;
}

/** Write a seeder script that POSTs /seed to the emulator and logs an event. */
function writeSeedScript(
	dir: string,
	options: { fail?: boolean; gateFile?: string; startedFile?: string } = {},
): string {
	const path = join(dir, "seed.ts");
	writeFileSync(
		path,
		`import { existsSync, writeFileSync } from "node:fs";
const emuUrl = process.env.EMULATOR_URL;
if (${JSON.stringify(options.startedFile ?? "")}) {
	writeFileSync(${JSON.stringify(options.startedFile ?? "")}, "started");
}
if (${JSON.stringify(options.gateFile ?? "")}) {
	const deadline = Date.now() + 10_000;
	while (!existsSync(${JSON.stringify(options.gateFile ?? "")}) && Date.now() < deadline) {
		await Bun.sleep(10);
	}
}
if (${JSON.stringify(Boolean(options.fail))}) {
	console.error("plantr: intentional failure");
	process.exit(2);
}
const res = await fetch(emuUrl + "/seed", { method: "POST" });
if (!res.ok) throw new Error("emulator not reachable: " + res.status);
console.log("plantr: seeded");
`,
	);
	return path;
}

/**
 * A checkout with an emulator the seed fills and an app that reads it, their
 * scripts and `apps` config, and the files that record what ran: `exportMarker`
 * on the emulator's SIGTERM, `bootFile` on the app's start.
 */
function scene(seedScript?: Parameters<typeof writeSeedScript>[1]) {
	const dir = tempDir("buncargo-post-seed-");
	writeFileSync(join(dir, "package.json"), "{}");
	const [emulatorPort, appPort] = freePorts(2);
	const exportMarker = join(dir, "exported.txt");
	const bootFile = join(dir, "app-boot.txt");
	const emulatorPath = writeEmulatorScript(dir, exportMarker);
	writeAppScript(dir, bootFile);
	writeSeedScript(dir, seedScript);

	const apps = {
		emulator: {
			port: emulatorPort,
			devCommand: "bun emulator.ts",
			readyWhen: /EMULATOR_READY/,
			stopGraceMs: 5_000,
		},
		app: {
			port: appPort,
			devCommand: "bun app.ts",
			healthEndpoint: "/",
		},
	};
	return { dir, emulatorPort, exportMarker, bootFile, emulatorPath, apps };
}

/** An environment in `dir`, stopped after the test. */
function environment<TApps extends AnyApps>(
	dir: string,
	config: Pick<DevConfig<AnyServices, TApps>, "apps" | "seed">,
) {
	const env = createDevEnvironment(
		{
			projectPrefix: "postseed",
			services: {},
			...config,
			options: { hosts: false, worktreeIsolation: false, verbose: false },
		},
		{ root: dir },
	);
	cleanups.push(() => env.stop());
	return env;
}

/** The scene's `dev.config.ts`, with a `seed.check` that `--seed` must ignore. */
function writeCliConfig({ dir, apps }: ReturnType<typeof scene>): void {
	const { readyWhen, ...emulator } = apps.emulator;
	writeFileSync(
		join(dir, "dev.config.ts"),
		`export default {
			projectPrefix: "cliseed",
			services: {},
			apps: {
				emulator: { ...${JSON.stringify(emulator)}, readyWhen: ${readyWhen} },
				app: ${JSON.stringify(apps.app)},
			},
			seed: {
				afterApps: ["emulator"],
				command: "bun seed.ts",
				check: async () => false,
			},
			options: { hosts: false, worktreeIsolation: false },
		};`,
	);
}

/** `buncargo dev --seed` in `dir`, on a developer's machine of its own. */
function devSeed(dir: string) {
	return spawnCli(dir, ["dev", "--seed"], {
		env: { ...NOT_CI, BUNCARGO_HOSTS: undefined, HOME: join(dir, "home") },
	});
}

describe("post-app seeding (seed.afterApps)", () => {
	it("waits for prerequisite apps, runs seed.check + seed.command, then starts dependent apps", async () => {
		const { dir, bootFile, apps } = scene();
		let checkSawEmulator = false;
		const env = environment(dir, {
			apps,
			seed: {
				afterApps: ["emulator"],
				command: "bun seed.ts",
				check: async ({ urls }) => {
					const state = await (await fetch(`${urls.emulator}/state`)).text();
					checkSawEmulator = state === "empty";
					return state === "empty";
				},
			},
		});

		const pids = await env.start({ watchdog: false, productionBuild: false });
		expect(pids?.emulator).toBeGreaterThan(0);
		expect(pids?.app).toBeGreaterThan(0);
		expect(checkSawEmulator).toBe(true);
		// Dependent app saw the seeded state immediately on boot!
		expect(readFileSync(bootFile, "utf8")).toBe("seeded");
		expect(await (await fetch(env.urls.app)).text()).toBe("seeded");
	}, 20_000);

	it("overlaps remaining apps when seed.beforeApps is false while still waiting for afterApps first", async () => {
		const gateDir = tempDir("buncargo-seed-gate-");
		const gateFile = join(gateDir, "release-seed.txt");
		const startedFile = join(gateDir, "seed-started.txt");
		const { dir, bootFile, apps } = scene({ gateFile, startedFile });
		const env = environment(dir, {
			apps: {
				...apps,
				// Starts after emulator is up, but does NOT wait for the gated seed!
				app: { ...apps.app, startAfter: ["emulator"] },
			},
			seed: {
				afterApps: ["emulator"],
				beforeApps: false,
				command: "bun seed.ts",
			},
		});

		const starting = env.start({ watchdog: false, productionBuild: false });
		// Wait until BOTH the seed started (after emulator ready) AND `app` booted
		// while the seed is still gated, proving overlap.
		await until(() => existsSync(startedFile) && existsSync(bootFile), {
			what: "the seed to start and app to boot",
			timeoutMs: 10_000,
		});
		// `app` booted before the seed finished.
		expect(readFileSync(bootFile, "utf8")).toBe("empty");

		// Now release the seed gate; `env.start()` waits for the seed to finish.
		writeFileSync(gateFile, "go");
		await starting;
		expect(await (await fetch(`${env.urls.emulator}/state`)).text()).toBe(
			"seeded",
		);
	}, 20_000);

	it("stops prerequisite apps cleanly when the post-app seed fails", async () => {
		const { dir, bootFile, exportMarker, apps } = scene({ fail: true });
		const env = environment(dir, {
			apps,
			seed: { afterApps: ["emulator"], command: "bun seed.ts" },
		});

		const caught = await env
			.start({ watchdog: false, productionBuild: false })
			.catch((error: unknown) => error);
		expect(caught).toBeInstanceOf(SeedFailedError);
		// Dependent app never spawned; emulator was stopped cleanly via SIGTERM.
		expect(existsSync(bootFile)).toBe(false);
		expect(readFileSync(exportMarker, "utf8")).toBe("exported-empty");
	}, 20_000);

	it("runs `buncargo dev --seed` by starting prerequisite apps, seeding, and tearing them down gracefully", async () => {
		const checkout = scene();
		const { dir, bootFile, exportMarker } = checkout;
		writeCliConfig(checkout);

		const { stdout, stderr, exitCode } = await devSeed(dir);

		expect({ exitCode, stderr }).toMatchObject({ exitCode: 0 });
		expect(Bun.stripANSI(stdout)).toContain("Seeding complete");
		// Non-prerequisite app must NOT have been started by `dev --seed`.
		expect(existsSync(bootFile)).toBe(false);
		// Emulator ran, received seeded state, and exited cleanly via SIGTERM (exporting data!).
		expect(readFileSync(exportMarker, "utf8")).toBe("exported-seeded");
	}, 20_000);

	it("reuses an already-running prerequisite app in `buncargo dev --seed` without stopping it", async () => {
		const checkout = scene();
		const { dir, emulatorPort, emulatorPath, exportMarker } = checkout;
		writeCliConfig(checkout);

		// Start the emulator independently first (simulating an already-running `buncargo dev`).
		const preExisting = Bun.spawn([process.execPath, emulatorPath], {
			cwd: dir,
			env: envWith({ PORT: String(emulatorPort) }),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		cleanups.push(async () => {
			if (isProcessAlive(preExisting.pid)) {
				preExisting.kill("SIGKILL");
				await preExisting.exited;
			}
		});

		// Wait until the pre-existing emulator answers HTTP.
		await until(
			() =>
				fetch(`http://127.0.0.1:${emulatorPort}/state`).then(
					(res) => res.ok,
					() => false,
				),
			{ what: "the pre-existing emulator", timeoutMs: 10_000 },
		);

		const { stdout, stderr, exitCode } = await devSeed(dir);

		expect({ exitCode, stderr }).toMatchObject({ exitCode: 0 });
		expect(Bun.stripANSI(stdout)).toContain("Seeding complete");
		// Pre-existing emulator was seeded AND kept running!
		expect(isProcessAlive(preExisting.pid)).toBe(true);
		expect(existsSync(exportMarker)).toBe(false);
		expect(
			await (await fetch(`http://127.0.0.1:${emulatorPort}/state`)).text(),
		).toBe("seeded");
	}, 20_000);
});
