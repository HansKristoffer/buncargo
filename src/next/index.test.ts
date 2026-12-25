import { describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { defineDevConfig } from "../config/define-config";
import { useTempDirs } from "../core/test-env.testing";
import {
	defaultNextConcurrency,
	NEXT_LOCAL_BIN,
	NEXT_TELEMETRY_OFF,
	nextAssetPath,
	nextConcurrencyEnv,
	nextTailwindCacheEnv,
	shellDefaultEnv,
} from "./app";
import { nextApp, readBuncargoNextOrigins, withBuncargo } from "./index";

const tempDir = useTempDirs();

const DEV = "phase-development-server";
const context = { defaultConfig: {} };

describe("readBuncargoNextOrigins", () => {
	// Before Next 16.3 its own `*.localhost` matched one label; a named host has several.
	it("allows every named host, at any depth", () => {
		expect(
			readBuncargoNextOrigins(
				{ __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: ".localhost,192.168.1.20" },
				undefined,
			).devOrigins,
		).toEqual(["**.localhost", "192.168.1.20"]);
	});

	it("allows the tailnet address and the tunnels' hosts", () => {
		const origins = readBuncargoNextOrigins(
			{
				WEB_PUBLIC_URL: "https://quiet-river.trycloudflare.com",
				API_PUBLIC_URL: "",
				WEB_URL: "https://web.myapp.localhost",
			},
			"100.101.102.103",
		);
		expect(origins.devOrigins).toEqual([
			"100.101.102.103",
			"quiet-river.trycloudflare.com",
		]);
		expect(origins.serverActionOrigins).toEqual([
			"quiet-river.trycloudflare.com",
		]);
	});
});

describe("withBuncargo", () => {
	const env = {
		__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: ".localhost",
		WEB_PUBLIC_URL: "https://quiet-river.trycloudflare.com",
	};

	it("adds the origins to `next dev`, keeping the config's own", async () => {
		const config = await withBuncargo(
			{
				reactStrictMode: true,
				allowedDevOrigins: ["preview.example.com"],
				experimental: {
					typedRoutes: true,
					serverActions: { bodySizeLimit: "2mb", allowedOrigins: ["a.com"] },
				},
			},
			{ env },
		)(DEV, context);

		expect(config.reactStrictMode).toBe(true);
		expect(config.allowedDevOrigins).toEqual(
			expect.arrayContaining(["preview.example.com", "**.localhost"]),
		);
		expect(config.experimental).toMatchObject({
			typedRoutes: true,
			serverActions: {
				bodySizeLimit: "2mb",
				allowedOrigins: ["a.com", "quiet-river.trycloudflare.com"],
			},
		});
	});

	it("leaves a production build's config alone", async () => {
		const own = { reactStrictMode: true };
		expect(
			await withBuncargo(own, { env })("phase-production-build", context),
		).toBe(own);
	});

	it("wraps a config function, passing the phase through", async () => {
		const phases: string[] = [];
		const config = await withBuncargo(
			async (phase) => {
				phases.push(phase);
				return { basePath: "/app" };
			},
			{ env },
		)(DEV, context);
		expect(phases).toEqual([DEV]);
		expect(config.basePath).toBe("/app");
		expect(config.allowedDevOrigins).toContain("**.localhost");
	});

	it("adds no Server Action origins without a tunnel", async () => {
		const own = { reactStrictMode: true };
		const config = await withBuncargo(own, { env: {} })(DEV, context);
		expect(config).not.toHaveProperty("experimental");
	});
});

describe("nextApp", () => {
	const compileCache = shellDefaultEnv(
		"NODE_COMPILE_CACHE",
		join(homedir(), ".buncargo", "cache", "node-compile"),
	);
	const adapterPath = nextAssetPath("dev-adapter.mjs");
	const adapter = shellDefaultEnv("NEXT_ADAPTER_PATH", adapterPath);
	const envPrefix = `${NEXT_TELEMETRY_OFF} ${nextConcurrencyEnv(2)} ${compileCache} ${adapter} ${nextTailwindCacheEnv()}`;

	/** What a shell prints running `command` with `env`. */
	async function run(
		command: string,
		env: Record<string, string> = {},
		cwd?: string,
	): Promise<string> {
		const child = Bun.spawn(["/bin/sh", "-c", command], {
			cwd,
			env: { PATH: process.env.PATH ?? "", PORT: "1", HOST: "x", ...env },
			stdout: "pipe",
		});
		return (await new Response(child.stdout).text()).trim();
	}

	it("starts next dev on the app's port and host, ready at its ready line", () => {
		const app = nextApp({ cwd: "apps/web", port: 3000, concurrency: 2 });
		expect(app).toEqual({
			cwd: "apps/web",
			port: 3000,
			host: "127.0.0.1",
			readyWhen: /Ready in/,
			nextDev: {
				turbopackCache: true,
				preserveNextEnv: true,
				routeHints: true,
				adapterPath,
			},
			devCommand: `${envPrefix} exec ${NEXT_LOCAL_BIN} dev --port=$PORT --hostname=$HOST`,
		});
		expect(nextApp({ port: 3000 }).devCommand).toMatch(
			/TOKIO_WORKER_THREADS=\$\{TOKIO_WORKER_THREADS-\d+\}/,
		);
	});

	it("takes the way to run Next, more arguments, concurrency, compileCache, and the app's own options", () => {
		const app = nextApp({
			port: 4000,
			next: "pnpm exec next",
			args: ["--turbopack"],
			concurrency: 2,
			compileCache: "/tmp/custom-cache",
			adapter: false,
			tailwindCache: false,
			host: "0.0.0.0",
			essential: false,
		});
		expect(app).toEqual({
			port: 4000,
			host: "0.0.0.0",
			essential: false,
			readyWhen: /Ready in/,
			nextDev: {
				turbopackCache: true,
				preserveNextEnv: true,
				routeHints: true,
			},
			devCommand: `${NEXT_TELEMETRY_OFF} ${nextConcurrencyEnv(2)} ${shellDefaultEnv("NODE_COMPILE_CACHE", "/tmp/custom-cache")} exec pnpm exec next dev --port=$PORT --hostname=$HOST --turbopack`,
		});

		const uncapped = nextApp({
			port: 4000,
			next: "pnpm exec next",
			concurrency: false,
			compileCache: false,
			adapter: false,
			tailwindCache: false,
			turbopackCache: false,
			preserveNextEnv: false,
			routeHints: false,
		});
		expect(uncapped.devCommand).toBe(
			`${NEXT_TELEMETRY_OFF} exec pnpm exec next dev --port=$PORT --hostname=$HOST`,
		);
		expect(uncapped).not.toHaveProperty("nextDev");
		expect(() => nextApp({ port: 4000, concurrency: 0 })).toThrow(RangeError);
		expect(() => nextApp({ port: 4000, concurrency: 1.5 })).toThrow(RangeError);
	});

	it("replaces the shell process with exec so no lingering wrapper shell stays alive", async () => {
		const { devCommand } = nextApp({
			port: 1,
			next: `sh -c 'echo $$' next`,
		});
		const child = Bun.spawn(["/bin/sh", "-c", devCommand], {
			env: { PATH: process.env.PATH ?? "", PORT: "1", HOST: "127.0.0.1" },
			stdout: "pipe",
		});
		const reportedPid = Number(
			(await new Response(child.stdout).text()).trim(),
		);
		expect(reportedPid).toBe(child.pid);
	});

	it("scales default Turbopack worker threads with core count and backs off under load", () => {
		expect(defaultNextConcurrency(1, 0)).toBe(1);
		expect(defaultNextConcurrency(2, 0)).toBe(2);
		expect(defaultNextConcurrency(4, 0)).toBe(4);
		expect(defaultNextConcurrency(8, 0)).toBe(4);
		expect(defaultNextConcurrency(16, 1)).toBe(8);
		expect(defaultNextConcurrency(32, 2)).toBe(16);
		expect(defaultNextConcurrency(64, 2)).toBe(16);
		expect(defaultNextConcurrency(64, 58)).toBe(6);
		expect(defaultNextConcurrency(64, 62)).toBe(4);
	});

	it.each([
		[
			"NODE_COMPILE_CACHE",
			{ compileCache: "/tmp/buncargo compile cache" },
			"/tmp/buncargo compile cache",
			["/custom/dir", ""],
		],
		["TURBO_TASKS_AVAILABLE_PARALLELISM", { concurrency: 3 }, "3", ["8"]],
		["TOKIO_WORKER_THREADS", { concurrency: 3 }, "3", ["6"]],
		["NEXT_TELEMETRY_DISABLED", {}, "1", ["0"]],
	] as const)(
		"sets %s unless the app's env already sets it",
		async (name, options, byDefault, given) => {
			const { devCommand } = nextApp({
				port: 1,
				next: `sh -c 'echo "$${name}"' next`,
				...options,
			});
			expect(await run(devCommand)).toBe(byDefault);
			for (const value of given) {
				expect(await run(devCommand, { [name]: value })).toBe(value);
			}
		},
	);

	it("wraps the command it builds, so the config need not rebuild it", () => {
		const app = nextApp({
			port: 1000,
			next: "pnpm exec next",
			concurrency: 2,
			wrap: (dev) => `${dev} | pnpm exec pino-pretty`,
		});
		expect(app.devCommand).toBe(
			`${envPrefix} pnpm exec next dev --port=$PORT --hostname=$HOST | pnpm exec pino-pretty`,
		);
		expect(app).not.toHaveProperty("wrap");
	});

	it("resolves ./node_modules/.bin/next directly when executable, else falls back to PATH", async () => {
		const withLocal = tempDir("buncargo-next-local-");
		const binDir = join(withLocal, "node_modules", ".bin");
		mkdirSync(binDir, { recursive: true });
		const localNext = join(binDir, "next");
		writeFileSync(localNext, '#!/bin/sh\necho "LOCAL:$*"\n');
		chmodSync(localNext, 0o755);

		const pathBinDir = tempDir("buncargo-next-path-");
		const pathNext = join(pathBinDir, "next");
		writeFileSync(pathNext, '#!/bin/sh\necho "PATH:$*"\n');
		chmodSync(pathNext, 0o755);

		const { devCommand } = nextApp({ port: 3000 });
		const env = { PATH: `${pathBinDir}:${process.env.PATH ?? ""}` };

		expect(await run(devCommand, env, withLocal)).toBe(
			"LOCAL:dev --port=1 --hostname=x",
		);
		const withoutLocal = tempDir("buncargo-next-fallback-");
		expect(await run(devCommand, env, withoutLocal)).toBe(
			"PATH:dev --port=1 --hostname=x",
		);
	});

	it("is an app a config takes, with its references checked", () => {
		const config = defineDevConfig({
			projectPrefix: "nextapp",
			services: {},
			apps: {
				api: { port: 4000, devCommand: "bun run dev" },
				web: nextApp({ port: 3000, requiredApps: ["api"] }),
			},
		});
		expect(config.apps?.web.requiredApps).toEqual(["api"]);
		// Compile-time only: never called.
		const _rejectsUnknownApp = () =>
			defineDevConfig({
				projectPrefix: "nextapp",
				services: {},
				apps: {
					api: { port: 4000, devCommand: "bun run dev" },
					// @ts-expect-error - "nope" is not an app of this config
					web: nextApp({ port: 3000, requiredApps: ["nope"] }),
				},
			});
	});
});
