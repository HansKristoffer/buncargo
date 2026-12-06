import { afterEach, describe, expect, it } from "bun:test";
import { NOT_CI, withEnv } from "../core/test-env.testing";
import { service } from "../docker-compose/services";
import {
	profileAppLimit,
	resolveApp,
	resolveConfig,
	resolveService,
} from "./resolve";
import { validateConfig } from "./validate-config";

const context = { port: 6000, host: "localhost", localIp: "10.0.0.2" };

describe("resolveService", () => {
	it("resolves a bare preset key like the preset's helper", () => {
		const bare = resolveService("postgres", { port: 5432 });
		const helper = resolveService("db", service.postgres());
		if (bare.kind !== "container" || helper.kind !== "container")
			throw new Error("both are containers with a port");

		const { url: bareUrl, serviceName: _bare, ...bareShape } = bare;
		const { url: helperUrl, serviceName: _helper, ...helperShape } = helper;
		expect(bareShape).toEqual(helperShape);
		expect(bare).toMatchObject({
			kind: "container",
			preset: "postgres",
			healthCheck: "pg_isready",
			env: { DATABASE_URL: "url" },
		});
		expect(bareUrl(context)).toBe(
			"postgresql://postgres:postgres@localhost:6000/postgres",
		);
		expect(helperUrl(context)).toBe(bareUrl(context));
	});

	it("takes a raw definition under a preset's key as a custom container", () => {
		const raw = resolveService("postgres", {
			port: 5432,
			docker: { image: "postgis/postgis:16" },
		});

		expect(raw.preset).toBeUndefined();
		expect(raw.env).toEqual({});
		expect(raw.port === undefined ? undefined : raw.url(context)).toBe(
			"http://localhost:6000",
		);
	});

	it("keeps a bare preset key without a port portless", () => {
		const portless = resolveService("redis", {});

		expect(portless.kind).toBe("portless");
		expect(portless.env).toEqual({});
	});
});

describe("resolveApp", () => {
	const ci = process.env.CI;
	afterEach(() => {
		if (ci === undefined) delete process.env.CI;
		else process.env.CI = ci;
	});

	it("reads an app's kind and readiness from what it declares", () => {
		expect(resolveApp({ port: 3000, devCommand: "dev" })).toMatchObject({
			kind: "server",
			readiness: { kind: "http", path: "/", declared: false },
			essential: true,
		});
		expect(
			resolveApp({ port: 3000, devCommand: "dev", healthEndpoint: "/health" })
				.readiness,
		).toEqual({ kind: "http", path: "/health", declared: true });
		expect(
			resolveApp({ port: 3000, devCommand: "dev", readyWhen: /up/ }).readiness,
		).toEqual({ kind: "output", pattern: /up/ });
		expect(resolveApp({ kind: "worker", devCommand: "run" })).toMatchObject({
			kind: "worker",
			readiness: { kind: "alive" },
		});
		expect(resolveApp({ port: 3000, devCommand: false }).kind).toBe("portOnly");
	});

	it("gives an app a minute to become ready, two in CI", () => {
		withEnv(NOT_CI, () => {
			expect(resolveApp({ port: 3000, devCommand: "dev" }).healthTimeout).toBe(
				60_000,
			);
			process.env.CI = "true";
			expect(resolveApp({ port: 3000, devCommand: "dev" }).healthTimeout).toBe(
				120_000,
			);
			expect(
				resolveApp({ port: 3000, devCommand: "dev", healthTimeout: 5000 })
					.healthTimeout,
			).toBe(5000);
		});
	});
});

describe("unknown keys", () => {
	it("rejects a misspelt app option instead of probing `/`", () => {
		expect(
			validateConfig({
				projectPrefix: "typo",
				services: {},
				apps: {
					api: { port: 3000, devCommand: "dev", healthEndpont: "/health" },
				},
			}),
		).toContainEqual(
			expect.stringContaining("apps.api.healthEndpont is not an option"),
		);
	});

	it("names the replacement for a renamed field", () => {
		expect(
			validateConfig({
				projectPrefix: "renamed",
				services: {},
				checks: [],
			}),
		).toEqual(["checks was renamed: use setupChecks"]);
	});

	it("rejects credentials on a custom container, which nothing reads", () => {
		expect(
			validateConfig({
				projectPrefix: "creds",
				services: {
					db: { port: 5432, database: "app", docker: { image: "mysql:8" } },
				},
			}),
		).toContainEqual(expect.stringContaining('Service "db" sets database'));
	});
});

describe("resolveConfig profiles", () => {
	const config = {
		projectPrefix: "shop",
		services: { postgres: service.postgres() },
		apps: {
			api: { port: 3000, devCommand: "bun dev" },
			web: { port: 3001, devCommand: "bun dev" },
		},
		tasks: {
			codegen: { command: "bun codegen", watch: { paths: ["schema"] } },
			seed: { command: "bun seed" },
		},
		profiles: {
			default: {
				apps: ["api"],
				tasks: { lint: { command: "bun lint" } },
			},
			all: { apps: "all" as const },
			empty: {},
			functions: {
				tasks: {
					codegen: false as const,
					seed: { command: "bun seed --functions" },
					functions: { command: "bun build:functions", onAppReady: ["api"] },
				},
			},
		},
	};

	it("adds, replaces and removes tasks by name for the active profile only", () => {
		const functionsTasks: Readonly<Record<string, unknown>> | undefined =
			resolveConfig(config, { profile: "functions" }).tasks;
		expect(functionsTasks).toEqual({
			seed: { command: "bun seed --functions" },
			functions: { command: "bun build:functions", onAppReady: ["api"] },
		});
		// A named profile replaces `default`, tasks included.
		expect(
			Object.keys(resolveConfig(config, { profile: "empty" }).tasks ?? {}),
		).toEqual(["codegen", "seed"]);
		expect(Object.keys(resolveConfig(config).tasks ?? {})).toEqual([
			"codegen",
			"seed",
			"lint",
		]);
	});

	it('lifts the default profile\'s app limit with apps: "all" or an empty profile', () => {
		expect(resolveConfig(config).activeApps).toEqual(new Set(["api"]));
		expect(
			resolveConfig(config, { profile: "all" }).activeApps,
		).toBeUndefined();
		expect(
			resolveConfig(config, { profile: "empty" }).activeApps,
		).toBeUndefined();
		expect(profileAppLimit(config.profiles.all)).toBeUndefined();
		expect(profileAppLimit(config.profiles.default)).toEqual(["api"]);
	});

	it("validates a profile's tasks like the config's", () => {
		expect(validateConfig(config)).toEqual([]);
		expect(
			validateConfig({
				...config,
				profiles: {
					broken: {
						apps: "every",
						tasks: { blank: { command: "" }, off: true },
					},
				},
			}),
		).toEqual([
			'profiles.broken.apps must be "all" or a nonempty array of app names',
			"profiles.broken.tasks.blank.command must be a nonempty string",
			"profiles.broken.tasks.off must be an object",
		]);
		expect(
			validateConfig({
				...config,
				profiles: {
					broken: {
						tasks: {
							gone: false,
							api: { command: "bun api", watch: { paths: ["src"] } },
							orphan: {
								command: "x",
								app: "mobile",
								requiredServices: ["redis"],
							},
							guarded: { command: "x", egressGuard: true },
							outside: { command: "x", cwd: "../outside" },
						},
					},
				},
			}),
		).toEqual([
			"profiles.broken.tasks.gone is false, but there is no tasks.gone to remove; delete the entry or add tasks.gone",
			'Reactive task "api" shares a name with apps.api; rename the task so its TUI pane and log file stay distinct.',
			'profiles.broken.tasks.orphan.app "mobile" must match a configured app key',
			'profiles.broken.tasks.orphan requires unknown service "redis"',
			"profiles.broken.tasks.guarded.egressGuard needs a top-level egressGuard to run behind; add egressGuard: { allow: [...] } to dev.config.ts",
			expect.stringContaining("profiles.broken.tasks.outside.cwd"),
		]);
	});
});
