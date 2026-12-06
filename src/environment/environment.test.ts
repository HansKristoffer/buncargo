import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineDevConfig } from "../config/define-config";
import { getProjectName } from "../core/ports";
import {
	fakeBinary,
	freePorts,
	NOT_CI,
	useTempDirs,
	withEnv,
} from "../core/test-env.testing";
import type { DevConfig, ServiceConfig } from "../types";
import { createDevEnvironment, internalsOf } from ".";

function createBaseConfig(
	options?: DevConfig<
		Record<string, ServiceConfig>,
		Record<string, never>
	>["options"],
): DevConfig<Record<string, ServiceConfig>, Record<string, never>> {
	return {
		projectPrefix: "myapp",
		services: {
			postgres: { port: 5432 },
		},
		options,
	};
}

const originalCwd = process.cwd();
afterEach(() => {
	process.chdir(originalCwd);
});
const tempDir = useTempDirs();

function createWorktreeRoot(worktreeName: string): string {
	const root = tempDir("buncargo-env-test-");
	writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: [] }));
	writeFileSync(
		join(root, ".git"),
		`gitdir: /tmp/repo/worktrees/${worktreeName}`,
	);
	return root;
}

describe("createDevEnvironment worktree isolation", () => {
	// Without `root`, the checkout is the one the working directory is in.
	it("uses worktree suffix in projectName when isolation is enabled (default)", () => {
		const root = createWorktreeRoot("Feature_A");
		process.chdir(root);
		const env = createDevEnvironment(createBaseConfig());
		expect(env.projectName).toBe(getProjectName("myapp", "feature-a", root));
	});

	it("does not include worktree suffix when isolation is disabled", () => {
		const root = createWorktreeRoot("Feature_A");
		const env = createDevEnvironment(
			createBaseConfig({ worktreeIsolation: false }),
			{ root },
		);
		expect(env.projectName).toBe(getProjectName("myapp", undefined, root));
	});

	it("composes explicit suffix with worktree suffix in stable order", () => {
		const root = createWorktreeRoot("Feature_A");
		const env = createDevEnvironment(createBaseConfig(), {
			root,
			suffix: "test",
		});
		expect(env.projectName).toBe(
			getProjectName("myapp", "test-feature-a", root),
		);
	});
});

it("keeps the CLI's internals off the environment a library user gets", () => {
	const env = createDevEnvironment(
		{
			...createBaseConfig(),
			seed: { command: "true" },
			tasks: { lint: { command: "true" } },
			setupChecks: [{ name: "ok", check: () => true }],
			preflight: [{ name: "ok", run: () => {} }],
		},
		{ root: tmpdir() },
	);

	const internal = [
		"seed",
		"setupChecks",
		"preflight",
		"tasks",
		"setNamedHostsActive",
		"composeModel",
		"ensureComposeFile",
		"planPortOffset",
	];
	expect(internal.filter((name) => name in env)).toEqual([]);
});

describe("withSuffix ports: assigned", () => {
	// Apple's `--publish` needs a host port: there the stack keeps its block.
	for (const [runtime, published] of [
		["docker", "127.0.0.1::5432"],
		["apple", "127.0.0.1:$" + "{POSTGRES_PORT:-5432}:5432"],
	] as const) {
		it(`publishes ${published} on ${runtime}`, () => {
			const env = createDevEnvironment(createBaseConfig(), {
				containerRuntime: runtime,
			}).withSuffix("ci-1a2b3c", { ports: "assigned" });

			expect(internalsOf(env).composeModel().services.postgres?.ports).toEqual([
				published,
			]);
		});
	}
});

describe("createDevEnvironment env builders", () => {
	it("keeps shared env separate from app-local env", () => {
		const env = createDevEnvironment(
			defineDevConfig({
				projectPrefix: "myapp",
				services: {
					postgres: { port: 5432 },
				},
				apps: {
					api: {
						port: 3000,
						devCommand: "bun run api",
						envVars: (_ports, urls) => ({
							WEBHOOK_URL: urls.api,
						}),
					},
					web: {
						port: 5173,
						devCommand: "bun run web",
						envVars: (_ports, urls) => ({
							VITE_API_URL: urls.api,
						}),
					},
				},
			}),
			{ root: createWorktreeRoot("Feature_App_Env") },
		);

		expect(env.buildEnvVars().DATABASE_URL).toBe(env.urls.postgres);
		// App-only names are not on the shared surface, so reading one needs a
		// widened view; the compile-time rejection is asserted below.
		const sharedEnv: Record<string, string | undefined> = env.buildEnvVars();
		expect(sharedEnv.VITE_API_URL).toBeUndefined();
		// @ts-expect-error - VITE_API_URL belongs to apps.web, not the shared env
		expect(env.buildEnvVars().VITE_API_URL).toBeUndefined();
		expect(env.buildAppEnvVars("web").VITE_API_URL).toBe(env.urls.api);
		expect(env.buildAppEnvVars("api").WEBHOOK_URL).toBe(env.urls.api);
	});

	it("merges the top-level env overlay onto shared env for every app", () => {
		const env = createDevEnvironment(
			defineDevConfig({
				projectPrefix: "myapp",
				services: {
					postgres: { port: 5432 },
				},
				apps: {
					api: { port: 3000, devCommand: "bun run api" },
					web: { port: 5173, devCommand: "bun run web", expose: true },
				},
				env: (_ports, urls, { publicUrls }) => ({
					WEB_URL: publicUrls.web ?? `${urls.web}/app`,
					VITE_API_URL: `${urls.api}/api`,
				}),
			}),
			{ root: createWorktreeRoot("Feature_Shared_Env") },
		);

		// Type-level: computed names are known, overlay keys fall to the index signature.
		const composeProject: string = env.buildEnvVars().COMPOSE_PROJECT_NAME;
		const apiPort: string = env.buildEnvVars().API_PORT;
		expect(composeProject).toBe(env.projectName);
		expect(apiPort).toBe(String(env.ports.api));

		expect(env.buildEnvVars().VITE_API_URL).toBe(`${env.urls.api}/api`);
		expect(env.buildEnvVars().WEB_URL).toBe(`${env.urls.web}/app`);
		expect(env.buildAppEnvVars("web").VITE_API_URL).toBe(`${env.urls.api}/api`);
		expect(env.buildAppEnvVars("api").VITE_API_URL).toBe(`${env.urls.api}/api`);
	});

	// A build cache keyed on it is shared between checkouts and machines.
	it("gives checkouts with their own ports, names and shell the same build fingerprint", () => {
		const fingerprints = ["Runner_1", "Runner_2"].map((name, index) => {
			const root = createWorktreeRoot(name);
			writeFileSync(join(root, ".env"), "DECLARED=from-file\n");
			return withEnv(
				{
					BUNCARGO_PORT_OFFSET: String(100 + index),
					PWD: `/shell-${index}`,
					SHLVL: String(index + 1),
				},
				() => {
					const env = createDevEnvironment(
						defineDevConfig({
							projectPrefix: "myapp",
							services: { postgres: { port: 5432 } },
							apps: {
								web: {
									port: 5173,
									devCommand: "bun run web",
									envVars: (_ports, urls) => ({ DB: urls.postgres }),
								},
							},
							options: { envFiles: [".env"] },
						}),
						{ root },
					);
					expect(env.buildAppEnvVars("web").PORT).toBe(String(5273 + index));
					return env.buildEnvFingerprint("web");
				},
			);
		});
		expect(fingerprints[0]).toBe(fingerprints[1]);
	});

	it("passes an app's host as HOST and dials it there", async () => {
		const [port] = freePorts(1);
		const env = createDevEnvironment(
			defineDevConfig({
				projectPrefix: "bound",
				services: {},
				apps: {
					admin: {
						port,
						host: "127.0.0.1",
						devCommand: `${JSON.stringify(process.execPath)} -e 'Bun.serve({ hostname: process.env.HOST, port: Number(process.env.PORT), fetch: () => new Response(process.env.HOST) })'`,
						healthEndpoint: "/",
					},
				},
			}),
			{ root: createWorktreeRoot("Bound_Host") },
		);
		try {
			const loopback = `http://127.0.0.1:${env.ports.admin}`;
			expect(env.loopbackUrls.admin).toBe(loopback);
			expect(env.buildEnvVars().ADMIN_LOOPBACK_URL).toBe(loopback);
			expect(env.buildAppEnvVars("admin").HOST).toBe("127.0.0.1");

			await env.start({ watchdog: false, verbose: false });
			expect(await (await fetch(env.loopbackUrls.admin)).text()).toBe(
				"127.0.0.1",
			);
		} finally {
			await env.stop({ verbose: false });
		}
	});

	it("puts BUNCARGO_URL_HOST in app URLs and leaves services on localhost", () => {
		withEnv({ BUNCARGO_URL_HOST: "worker.tailnet.ts.net" }, () => {
			const env = createDevEnvironment(
				defineDevConfig({
					projectPrefix: "remote",
					services: { postgres: { port: 5432 } },
					apps: { web: { port: 3001, devCommand: "bun run web" } },
				}),
				{ root: createWorktreeRoot("Remote_Host") },
			);

			expect(env.urls.web).toBe(
				`http://worker.tailnet.ts.net:${env.ports.web}`,
			);
			expect(env.urls.postgres).toContain("@localhost:");
			const vars = env.buildEnvVars();
			expect(vars.WEB_URL).toBe(env.urls.web);
			expect(vars.WEB_LOOPBACK_URL).toBe(`http://localhost:${env.ports.web}`);
			expect(vars.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS).toBe(
				"worker.tailnet.ts.net",
			);
		});
	});

	it("rewrites app URLs when named hosts are activated", () => {
		// This one does not depend on the CI gate today, since the plan is built
		// from config and activated explicitly. But clearing `CI` alone reads as
		// if it did, which is the half-measure that broke the sibling test.
		withEnv({ BUNCARGO_HOSTS: undefined }, () => {
			const env = createDevEnvironment(
				defineDevConfig({
					projectPrefix: "serpier",
					services: {
						postgres: { port: 5432 },
						mailpit: { port: 8025, secondaryPort: 1025 },
					},
					apps: {
						api: { port: 3000, devCommand: "bun run api" },
						web: { port: 3001, devCommand: "bun run web" },
					},
					options: { hosts: true, primaryApp: "web" },
				}),
				{ root: createWorktreeRoot("Feature_Hosts") },
			);

			expect(env.hosts?.plan.some((entry) => entry.name === "api")).toBe(true);
			expect(env.urls.api).toBe(`http://localhost:${env.ports.api}`);
			internalsOf(env).setNamedHostsActive(true);
			expect(env.urls.web).toBe("https://feature-hosts.serpier.localhost");
			expect(env.urls.api).toBe("https://feature-hosts.api.serpier.localhost");
			expect(env.urls.mailpit).toBe(
				"https://feature-hosts.mailpit.serpier.localhost",
			);
			expect(env.urls.postgres).toContain("postgresql://");
			expect(env.buildEnvVars().__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS).toBe(
				".localhost",
			);
			// A framework plugin in the app derives its dev-server config from
			// these, so they have to name the app and its own host, not the primary.
			const webEnv = env.buildAppEnvVars("web");
			expect(webEnv.BUNCARGO_APP_NAME).toBe("web");
			expect(webEnv.ASTRO_DEV_BACKGROUND).toBe("1");
			expect(webEnv.ASTRO_PREVIEW_BACKGROUND).toBe("1");
			expect(webEnv.BUNCARGO_APP_HOSTNAME).toBe(
				"feature-hosts.serpier.localhost",
			);
			expect(env.buildAppEnvVars("api").BUNCARGO_APP_HOSTNAME).toBe(
				"feature-hosts.api.serpier.localhost",
			);
			// `env` and `status` name only the entries whose route is live.
			internalsOf(env).setNamedHostsActive(true, {
				hostnames: ["feature-hosts.serpier.localhost"],
			});
			expect(env.urls.web).toBe("https://feature-hosts.serpier.localhost");
			expect(env.urls.api).toBe(`http://localhost:${env.ports.api}`);
			internalsOf(env).setNamedHostsActive(false);
			expect(env.urls.api).toBe(`http://localhost:${env.ports.api}`);
			// No named host means the browser reaches the dev server directly, so
			// advertising a hostname would send HMR to a proxy that is not serving.
			const plainEnv: Record<string, string | undefined> =
				env.buildAppEnvVars("web");
			expect(plainEnv.BUNCARGO_APP_NAME).toBe("web");
			expect(plainEnv.BUNCARGO_APP_HOSTNAME).toBeUndefined();
		});
	});

	it("serves app URLs through Tailscale and leaves loopback, LAN and services alone", () => {
		// What a remote dev server sets; CI would turn every mode off.
		withEnv(
			{
				...NOT_CI,
				BUNCARGO_HOSTS: "tailscale",
				BUNCARGO_URL_HOST: undefined,
				BUNCARGO_LOCAL_IP: "100.64.0.7",
			},
			() => {
				const env = createDevEnvironment(
					defineDevConfig({
						projectPrefix: "remote",
						services: {
							postgres: { port: 5432 },
							mailpit: { port: 8025, secondaryPort: 1025 },
						},
						apps: {
							api: { port: 3000, devCommand: "bun run api" },
							web: { port: 3001, devCommand: "bun run web" },
						},
						options: { hosts: true },
					}),
					{ root: createWorktreeRoot("Remote_Tailscale") },
				);
				const served = `https://box.tail1234.ts.net:${env.ports.web + 20_000}`;

				expect(env.hosts?.mode).toBe("tailscale");
				expect(env.urls.web).toBe(`http://localhost:${env.ports.web}`);
				internalsOf(env).setNamedHostsActive(true, {
					tailscaleUrls: { web: served },
				});

				expect(env.urls.web).toBe(served);
				// Not served (Tailscale did not answer for it): its plain URL.
				expect(env.urls.api).toBe(`http://localhost:${env.ports.api}`);
				expect(env.urls.mailpit).toBe(`http://localhost:${env.ports.mailpit}`);
				expect(env.loopbackUrls.web).toBe(`http://localhost:${env.ports.web}`);
				expect(env.urls.webLocal).toBe(`http://100.64.0.7:${env.ports.web}`);
				// The HTTPS port is Tailscale's, not a port of the run.
				expect(Object.keys(env.ports).sort()).toEqual([
					"api",
					"mailpit",
					"mailpitSecondary",
					"postgres",
					"web",
				]);
				const vars = env.buildEnvVars();
				expect(vars.WEB_URL).toBe(served);
				expect(vars.WEB_LOOPBACK_URL).toBe(`http://localhost:${env.ports.web}`);
				expect(vars.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS).toBe(
					"box.tail1234.ts.net",
				);
				// Those name the loopback daemon, which is not serving this app.
				const webEnv: Record<string, string | undefined> =
					env.buildAppEnvVars("web");
				expect(webEnv.BUNCARGO_APP_HOSTNAME).toBeUndefined();

				internalsOf(env).setNamedHostsActive(false);
				expect(env.urls.web).toBe(`http://localhost:${env.ports.web}`);
			},
		);
	});
});

it("lets app overrides replace Astro supervision markers", () => {
	const env = createDevEnvironment({
		projectPrefix: "astro-env",
		services: {},
		apps: {
			web: {
				port: 3000,
				devCommand: false,
				staticEnv: { ASTRO_DEV_BACKGROUND: "" },
				envVars: () => ({ ASTRO_PREVIEW_BACKGROUND: "custom" }),
			},
		},
	});
	expect(env.buildAppEnvVars("web").ASTRO_DEV_BACKGROUND).toBe("");
	expect(env.buildAppEnvVars("web").ASTRO_PREVIEW_BACKGROUND).toBe("custom");
});

describe("suffixed environments", () => {
	// A second stack in one checkout (`buncargo ci`, test isolation) must not
	// overwrite the compose file the checkout's own dev run reads.
	it("gets its own compose file", () => {
		const root = createWorktreeRoot("suffix");
		const env = createDevEnvironment(createBaseConfig(), { root });
		expect(env.composeFile).toBe(".buncargo/docker-compose.generated.yml");
		expect(internalsOf(env).ensureComposeFile()).toBe(env.composeFile);
		expect(existsSync(join(root, env.composeFile))).toBe(true);
		const ci = env.withSuffix("ci");
		expect(ci.composeFile).toBe(".buncargo/docker-compose.ci.generated.yml");
		expect(ci.projectName).toBe(
			`${env.projectName.replace(/-suffix$/, "")}-ci-suffix`,
		);
	});

	// Sharing a configured file, `ci` overwrote the dev stack's model with
	// its tmpfs one, and threw with `writeStrategy: "if-missing"`.
	it("puts its compose file beside an explicitly configured one", () => {
		const root = createWorktreeRoot("explicit");
		const config = {
			...createBaseConfig(),
			docker: { generatedFile: "docker/compose.yml" },
		};
		const dev = createDevEnvironment(config, { root });
		const ci = createDevEnvironment(config, { root, suffix: "ci" });
		expect(dev.composeFile).toBe("docker/compose.yml");
		expect(internalsOf(dev).ensureComposeFile()).toBe("docker/compose.yml");
		expect(existsSync(join(root, "docker/compose.yml"))).toBe(true);
		expect(ci.composeFile).toBe("docker/compose.ci.yml");
	});
});

it("filters the run banner and only asks integrations for displayed apps", () => {
	const hints: string[] = [];
	const env = createDevEnvironment({
		projectPrefix: "banner",
		services: {
			db: { port: 5432, docker: { image: "postgres:17" } },
			cache: { port: 6379, docker: { image: "redis:7" } },
		},
		apps: {
			api: { port: 3000, devCommand: false, requiredServices: ["db"] },
			expoApp: { port: 8081, devCommand: false },
		},
		integrations: [
			{
				name: "hint-test",
				bannerHint: ({ name }) => {
					hints.push(name);
					return `hint-${name}`;
				},
			},
		],
	});
	const lines: string[] = [];
	const original = console.log;
	console.log = (...args) => {
		lines.push(args.join(" "));
	};
	try {
		env.logInfo(undefined, undefined, {
			appNames: ["api"],
			requiredServiceKeys: ["db"],
		});
		expect(lines.join("\n")).toContain("api");
		expect(lines.join("\n")).toContain("db");
		expect(lines.join("\n")).not.toContain("expoApp");
		expect(lines.join("\n")).not.toContain("cache");
		expect(hints).toEqual(["api"]);
		lines.length = 0;
		hints.length = 0;
		env.logInfo();
		expect(lines.join("\n")).toContain("expoApp");
		expect(lines.join("\n")).toContain("cache");
		expect(hints).toEqual(["api", "expoApp"]);
	} finally {
		console.log = original;
	}
});

describe("createDevEnvironment integrations", () => {
	it("tells config() the checkout root, not the working directory", () => {
		const root = tempDir("buncargo-env-root-");
		let seen: string | undefined;
		// The working directory is some other project's, as for a script
		// that loads this checkout's environment from elsewhere.
		createDevEnvironment(
			{
				...createBaseConfig(),
				integrations: [
					{
						name: "probe",
						config: (config, ctx) => {
							seen = ctx?.root;
							return config;
						},
					},
				],
			},
			{ root },
		);
		expect(seen).toBe(root);
	});
});

// `unsetEnv` was module state: the environment built last decided for every
// environment in the process.
it("keeps each environment's own unsetEnv from the commands it runs", async () => {
	const root = createWorktreeRoot("unset-env");
	const environment = (unsetEnv: string[]) =>
		createDevEnvironment(
			{ projectPrefix: "unset", services: {}, apps: {}, unsetEnv },
			{ root },
		);
	const seen = async (env: ReturnType<typeof environment>) =>
		(
			await env.exec(
				// biome-ignore lint/suspicious/noTemplateCurlyInString: shell expansions
				'printf "%s %s" "${BUNCARGO_TEST_FIRST:-unset}" "${BUNCARGO_TEST_SECOND:-unset}"',
				{ secrets: false },
			)
		).stdout;
	await withEnv(
		{ BUNCARGO_TEST_FIRST: "first", BUNCARGO_TEST_SECOND: "second" },
		async () => {
			const first = environment(["BUNCARGO_TEST_FIRST"]);
			const second = environment(["BUNCARGO_TEST_SECOND"]);

			expect(await seen(first)).toBe("unset second");
			expect(await seen(second)).toBe("first unset");
		},
	);
});

it('runs exec on the Node the checkout asks for under node: "project", and keeps PATH out of the fingerprint', async () => {
	const root = createWorktreeRoot("project-node");
	const nvmDir = join(root, ".fake-nvm");
	const binDir = join(nvmDir, "versions", "node", "v22.23.5", "bin");
	mkdirSync(binDir, { recursive: true });
	fakeBinary(binDir, "node", 'echo "v22.23.5"\n');
	writeFileSync(join(root, ".nvmrc"), "v22\n");
	const environment = (node: "project" | undefined) =>
		createDevEnvironment(
			{
				projectPrefix: "node",
				services: {},
				apps: { web: { port: 3000, devCommand: "true" } },
				...(node ? { node } : {}),
			},
			{ root },
		);
	await withEnv({ NVM_DIR: nvmDir }, async () => {
		const chosen = environment("project");
		expect(chosen.projectNode?.install).toMatchObject({
			version: "22.23.5",
			manager: "nvm",
		});
		const vars = (env: ReturnType<typeof environment>) =>
			env.buildEnvVars() as Record<string, string>;
		expect(vars(chosen).PATH?.split(":")[0]).toBe(binDir);
		expect(
			(await chosen.exec("node --version", { secrets: false })).stdout.trim(),
		).toBe("v22.23.5");
		// A cache key shared between machines never names this one's PATH.
		expect(chosen.buildEnvFingerprint("web")).toBe(
			environment(undefined).buildEnvFingerprint("web"),
		);

		const off = environment(undefined);
		expect(off.projectNode).toBeUndefined();
		expect(vars(off).PATH).toBeUndefined();
	});
});
