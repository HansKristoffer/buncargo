import { describe, expect, it } from "bun:test";
import { getEnvVar } from "../core/utils";
import { service } from "../docker-compose/services";
import type {
	AnyDevConfig,
	AppConfig,
	ComputedPublicUrls,
	DevConfig,
	EnvValues,
	ServiceConfig,
} from "../types";
import { validateConfig } from ".";
import { defineDevConfig } from "./define-config";
import { mergeConfigs } from "./merge-configs";

function createValidConfig(): DevConfig<
	{ postgres: ServiceConfig },
	{ api: AppConfig }
> {
	return {
		projectPrefix: "myapp",
		services: {
			postgres: { port: 5432 },
		},
		apps: {
			api: { port: 3000, devCommand: "bun run dev" },
		},
	};
}

describe("validateConfig", () => {
	describe("projectPrefix validation", () => {
		it("returns error when projectPrefix is missing", () => {
			const config = createValidConfig();
			config.projectPrefix = "";

			const errors = validateConfig(config);

			expect(errors).toContain("projectPrefix is required");
		});

		it("returns error when projectPrefix starts with number", () => {
			const config = createValidConfig();
			config.projectPrefix = "1myapp";

			const errors = validateConfig(config);

			expect(errors).toContain(
				"projectPrefix must start with a letter and contain only lowercase letters, numbers, and hyphens",
			);
		});

		it("returns error when projectPrefix contains uppercase", () => {
			const config = createValidConfig();
			config.projectPrefix = "MyApp";

			const errors = validateConfig(config);

			expect(errors).toContain(
				"projectPrefix must start with a letter and contain only lowercase letters, numbers, and hyphens",
			);
		});

		it("returns error when projectPrefix contains special characters", () => {
			const config = createValidConfig();
			config.projectPrefix = "my_app";

			const errors = validateConfig(config);

			expect(errors).toContain(
				"projectPrefix must start with a letter and contain only lowercase letters, numbers, and hyphens",
			);
		});

		it("accepts valid projectPrefix with letters, numbers, and hyphens", () => {
			const config = createValidConfig();
			config.projectPrefix = "my-app-123";

			const errors = validateConfig(config);

			expect(errors).not.toContain(
				"projectPrefix must start with a letter and contain only lowercase letters, numbers, and hyphens",
			);
		});
	});

	describe("services validation", () => {
		it("accepts empty services", () => {
			expect(
				validateConfig({
					projectPrefix: "marketing",
					services: {},
					apps: { web: { port: 3000, devCommand: "bun run dev" } },
				}),
			).toEqual([]);
		});

		it("reports missing services as one error before checking references", () => {
			const missing = [
				"services must be an object (use {} for app-only configurations)",
			];

			expect(validateConfig({ projectPrefix: "myapp" })).toEqual(missing);
			expect(
				validateConfig({
					projectPrefix: "myapp",
					seed: { command: "bun run seed", requiredServices: ["db"] },
				}),
			).toEqual(missing);
		});

		it("accepts a service without a host port", () => {
			const config = {
				projectPrefix: "myapp",
				services: {
					postgres: {},
				},
			} as unknown as DevConfig<
				Record<string, ServiceConfig>,
				Record<string, AppConfig>
			>;

			const errors = validateConfig(config);

			expect(errors).toEqual([]);
		});

		it("returns error when service port is 0", () => {
			const config = {
				projectPrefix: "myapp",
				services: {
					postgres: { port: 0 },
				},
			};

			const errors = validateConfig(config);

			expect(errors).toContain(
				"services.postgres.port must be an integer between 1 and 65535",
			);
		});

		it("returns error when service port exceeds 65535", () => {
			const config = {
				projectPrefix: "myapp",
				services: {
					postgres: { port: 65536 },
				},
			};

			const errors = validateConfig(config);

			expect(errors).toContain(
				"services.postgres.port must be an integer between 1 and 65535",
			);
		});

		it("accepts valid service port", () => {
			const config = {
				projectPrefix: "myapp",
				services: {
					postgres: { port: 5432 },
				},
			};

			const errors = validateConfig(config);

			expect(errors).toHaveLength(0);
		});

		it("returns error for duplicate derived env aliases", () => {
			const config = {
				projectPrefix: "myapp",
				services: {
					primary: service.custom({
						port: 5432,
						env: {
							DATABASE_URL: "url",
						},
						docker: {
							image: "postgres:16-alpine",
						},
					}),
					replica: service.custom({
						port: 5433,
						env: {
							DATABASE_URL: "url",
						},
						docker: {
							image: "postgres:16-alpine",
						},
					}),
				},
			};

			const errors = validateConfig(config);

			expect(errors).toContain(
				'Derived env var "DATABASE_URL" is declared by multiple services (primary, replica). Rename one of them or use explicit service.env mappings.',
			);
		});

		it("returns error when service env uses secondaryPort without configuring it", () => {
			const config = {
				projectPrefix: "myapp",
				services: {
					clickhouse: service.custom({
						port: 8123,
						env: {
							CLICKHOUSE_TCP_PORT: "secondaryPort",
						},
						docker: {
							image: "clickhouse/clickhouse-server:24-alpine",
						},
					}),
				},
			};

			const errors = validateConfig(config);

			expect(errors).toContain(
				'Service "clickhouse" declares env "CLICKHOUSE_TCP_PORT" from secondaryPort but no secondaryPort is configured.',
			);
		});

		it("reports an out-of-range secondaryPort once", () => {
			expect(
				validateConfig({
					projectPrefix: "myapp",
					services: { postgres: { port: 5432, secondaryPort: 70000 } },
				}),
			).toEqual([
				"services.postgres.secondaryPort must be an integer between 1 and 65535",
			]);
		});

		it("reports an unknown depends_on once when an app requires the service", () => {
			expect(
				validateConfig({
					projectPrefix: "myapp",
					services: {
						postgres: {
							port: 5432,
							docker: { image: "postgres:17", depends_on: ["cache"] },
						},
					},
					apps: {
						api: {
							port: 3000,
							devCommand: "bun run dev",
							requiredServices: ["postgres"],
						},
					},
				}),
			).toEqual([
				'Service "postgres" depends on unknown Compose service "cache"',
			]);
		});
	});

	describe("apps validation", () => {
		it("returns error when app has no devCommand", () => {
			const config = {
				projectPrefix: "myapp",
				services: {
					postgres: { port: 5432 },
				},
				apps: {
					api: { port: 3000 },
				},
			} as unknown as DevConfig<
				Record<string, ServiceConfig>,
				Record<string, AppConfig>
			>;

			const errors = validateConfig(config);

			expect(errors).toContain('App "api" must have a devCommand');
		});

		it("returns error when app has no port", () => {
			const config = {
				projectPrefix: "myapp",
				services: {
					postgres: { port: 5432 },
				},
				apps: {
					api: { devCommand: "bun run dev" },
				},
			} as unknown as DevConfig<
				Record<string, ServiceConfig>,
				Record<string, AppConfig>
			>;

			const errors = validateConfig(config);

			expect(errors).toEqual([
				"apps.api.port must be an integer between 1 and 65535",
			]);
		});

		it("accepts valid app config", () => {
			const config = createValidConfig();

			const errors = validateConfig(config);

			expect(errors).toHaveLength(0);
		});

		it("returns error when app requires an unknown service", () => {
			const config = {
				projectPrefix: "myapp",
				services: {
					postgres: { port: 5432 },
				},
				apps: {
					api: {
						port: 3000,
						devCommand: "bun run dev",
						requiredServices: ["redis"],
					},
				},
			};

			const errors = validateConfig(config);

			expect(errors).toEqual(['App "api" requires unknown service "redis"']);
		});

		it("returns error when app requires an unknown app", () => {
			const config = {
				projectPrefix: "myapp",
				services: {
					postgres: { port: 5432 },
				},
				apps: {
					expo: {
						port: 8081,
						devCommand: "bun run expo",
						requiredApps: ["api"],
					},
				},
			};

			const errors = validateConfig(config);

			expect(errors).toEqual(['App "expo" requires unknown app "api"']);
		});

		it("accepts devCommand: false and healthEndpoint: false", () => {
			const config = {
				projectPrefix: "myapp",
				services: {
					postgres: { port: 5432 },
				},
				apps: {
					metro: {
						port: 8081,
						devCommand: false as const,
						healthEndpoint: false as const,
					},
				},
			};

			expect(validateConfig(config)).toHaveLength(0);
		});

		it("returns error when more than one app is interactive", () => {
			const config = {
				projectPrefix: "myapp",
				services: {
					postgres: { port: 5432 },
				},
				apps: {
					api: {
						port: 3000,
						devCommand: "bun run api",
						interactive: true,
					},
					expo: {
						port: 8081,
						devCommand: "bun run expo",
						interactive: true,
					},
				},
			};

			const errors = validateConfig(config);

			expect(errors).toContain(
				"Only one app may set interactive: true. Found: api, expo",
			);
		});

		it("returns error when requiredApps contain a cycle", () => {
			const config = {
				projectPrefix: "myapp",
				services: {
					postgres: { port: 5432 },
				},
				apps: {
					api: {
						port: 3000,
						devCommand: "bun run api",
						requiredApps: ["expo"],
					},
					expo: {
						port: 8081,
						devCommand: "bun run expo",
						requiredApps: ["api"],
					},
				},
			};

			const errors = validateConfig(config);

			expect(errors).toEqual([
				"Circular requiredApps dependency: api -> expo -> api",
			]);
		});

		it("reports each startAfter problem once", () => {
			const withStartAfter = (apps: Record<string, string[]>) =>
				validateConfig({
					projectPrefix: "myapp",
					services: {},
					apps: Object.fromEntries(
						Object.entries(apps).map(([name, startAfter], index) => [
							name,
							{ port: 3000 + index, devCommand: "bun run dev", startAfter },
						]),
					),
				});

			expect(withStartAfter({ api: ["web"] })).toEqual([
				'App "api" starts after unknown app "web"',
			]);
			expect(withStartAfter({ api: ["api"] })).toEqual([
				"Circular startAfter dependency: api -> api",
			]);
			expect(withStartAfter({ api: ["web"], web: ["api"] })).toEqual([
				"Circular startAfter dependency: api -> web -> api",
			]);
		});
	});

	describe("valid config", () => {
		it("accepts config without apps", () => {
			const config = {
				projectPrefix: "myapp",
				services: {
					postgres: { port: 5432 },
				},
			};

			const errors = validateConfig(config);

			expect(errors).toHaveLength(0);
		});

		it("accepts a top-level env overlay", () => {
			const config = defineDevConfig({
				projectPrefix: "myapp",
				services: {
					postgres: { port: 5432 },
				},
				apps: {
					web: { port: 5173, devCommand: "bun run dev" },
				},
				env: (_ports, urls) => ({
					VITE_API_URL: urls.postgres,
				}),
			});

			expect(validateConfig(config)).toEqual([]);
		});

		it("accepts staticEnv", () => {
			const config = {
				projectPrefix: "myapp",
				services: {
					postgres: { port: 5432 },
				},
				apps: {
					api: {
						port: 3000,
						devCommand: "bun run dev",
						staticEnv: { SECRETS_ENV: "dev" },
					},
				},
			} as unknown as DevConfig<
				Record<string, ServiceConfig>,
				Record<string, AppConfig>
			>;

			expect(validateConfig(config)).toEqual([]);
		});
	});

	describe("docker generation validation", () => {
		it("returns error when generatedFile is absolute", () => {
			const config = createValidConfig();
			config.docker = { generatedFile: "/tmp/docker-compose.yml" };

			const errors = validateConfig(config);

			expect(errors).toContain(
				"docker.generatedFile must be a relative path inside the repo.",
			);
		});

		it("returns error when generatedFile points outside repo", () => {
			const config = createValidConfig();
			config.docker = { generatedFile: "../docker-compose.yml" };

			const errors = validateConfig(config);

			expect(errors).toContain(
				"docker.generatedFile cannot point outside the repository root.",
			);
		});

		it("accepts every valid docker.runtime", () => {
			for (const runtime of ["docker", "apple", "auto"] as const) {
				const config = createValidConfig();
				config.docker = { runtime };
				expect(validateConfig(config)).toEqual([]);
			}
		});

		it("returns error for an unknown docker.runtime", () => {
			const config = createValidConfig();
			config.docker = {
				runtime: "podman" as unknown as "docker",
			};

			expect(validateConfig(config)).toContain(
				'docker.runtime "podman" is invalid. Use "docker", "apple", "auto".',
			);
		});

		it("returns error when docker.binary is relative", () => {
			const config = createValidConfig();
			config.docker = { binary: "bin/container" };

			expect(validateConfig(config)).toContain(
				"docker.binary must be an absolute path to a runtime binary.",
			);
		});

		it("returns error for non-built-in service without docker definition", () => {
			const config: DevConfig<
				{ nats: ServiceConfig },
				Record<string, never>
			> = {
				projectPrefix: "myapp",
				services: {
					nats: { port: 4222 },
				},
			};

			const errors = validateConfig(config);

			expect(errors).toContain(
				'Service "nats" needs docker: a preset (docker: service.postgres(), or a key named after one: postgres, redis, clickhouse, mailpit, typesense, minio) or a raw Compose definition.',
			);
		});

		it("returns error for duplicate compose service names", () => {
			const config: DevConfig<
				{ postgres: ServiceConfig; shadow: ServiceConfig },
				Record<string, never>
			> = {
				projectPrefix: "myapp",
				services: {
					postgres: { port: 5432, serviceName: "database" },
					shadow: {
						port: 5433,
						serviceName: "database",
						docker: { image: "postgres:16-alpine" },
					},
				},
			};

			const errors = validateConfig(config);

			expect(errors).toContain(
				'Duplicate compose service name "database". Use unique serviceName values.',
			);
		});
	});

	describe("prisma validation", () => {
		it("returns error when prisma.service is unknown", () => {
			// A typed config rejects this at compile time; the runtime guard covers
			// configs loaded from disk, whose service keys are only known as strings.
			const config = createValidConfig() as AnyDevConfig;
			config.prisma = { service: "redis" };

			const errors = validateConfig(config);

			expect(errors).toContain(
				'prisma.service "redis" must match a configured service key',
			);
		});

		it("returns error when prisma.cwd is absolute", () => {
			const config = createValidConfig();
			config.prisma = { cwd: "/tmp/prisma" };

			const errors = validateConfig(config);

			expect(errors).toContain(
				"prisma.cwd must be a relative path inside the repo.",
			);
		});

		it("returns error when prisma.cwd points outside the repo", () => {
			const config = createValidConfig();
			config.prisma = { cwd: "../prisma" };

			const errors = validateConfig(config);

			expect(errors).toContain(
				"prisma.cwd cannot point outside the repository root.",
			);
		});
	});

	describe("options.envFile validation", () => {
		it("rejects empty/whitespace envFile paths and duplicate targets", () => {
			const emptyPath = createValidConfig();
			emptyPath.options = { envFile: { path: "   " } };
			expect(validateConfig(emptyPath)).toContain(
				"options.envFile.path must be a nonempty path",
			);

			const dupes = createValidConfig();
			dupes.options = {
				envFile: ["apps/web/.env", { path: "./apps/web/.env" }],
			};
			expect(validateConfig(dupes)).toContain(
				'options.envFile lists "./apps/web/.env" twice',
			);
		});
	});
});

describe("mergeConfigs", () => {
	it("merges projectPrefix from override", () => {
		const base = createValidConfig();
		const override = { projectPrefix: "newapp" };

		const result = mergeConfigs(base, override);

		expect(result.projectPrefix).toBe("newapp");
	});

	it("deep merges services", () => {
		const base = createValidConfig();
		const override = {
			services: {
				redis: { port: 6379 },
			},
		};

		const result = mergeConfigs(base, override);

		expect(result.services.postgres).toEqual({ port: 5432 });
		expect(result.services.redis).toEqual({ port: 6379 });
	});

	it("deep merges apps", () => {
		const base = createValidConfig();
		const override = {
			apps: {
				web: { port: 5173, devCommand: "bun run dev:web" },
			},
		};

		const result = mergeConfigs(base, override);

		expect(result.apps?.api).toEqual({ port: 3000, devCommand: "bun run dev" });
		expect(result.apps?.web).toEqual({
			port: 5173,
			devCommand: "bun run dev:web",
		});
	});

	it("preserves app dependency metadata when merging apps", () => {
		const base: DevConfig<
			Record<string, ServiceConfig>,
			Record<string, AppConfig>
		> = {
			projectPrefix: "deps",
			services: {
				postgres: { port: 5432 },
				redis: { port: 6379 },
			},
			apps: {
				api: {
					port: 3000,
					devCommand: "bun run api",
					requiredServices: ["postgres", "redis"],
				},
			},
		};
		const override: Partial<
			DevConfig<Record<string, ServiceConfig>, Record<string, AppConfig>>
		> = {
			apps: {
				expo: {
					port: 8081,
					devCommand: "bun run expo",
					requiredApps: ["api"],
				},
			},
		};

		const result = mergeConfigs(base, override);

		expect(result.apps?.api.requiredServices).toEqual(["postgres", "redis"]);
		expect(result.apps?.expo.requiredApps).toEqual(["api"]);
	});

	it("deep merges hooks", () => {
		const hook1 = async () => {};
		const hook2 = async () => {};

		const base: DevConfig<
			{ postgres: ServiceConfig },
			Record<string, never>
		> = {
			projectPrefix: "myapp",
			services: { postgres: { port: 5432 } },
			hooks: { afterContainersReady: hook1 },
		};
		const override = {
			hooks: { beforeServers: hook2 },
		};

		const result = mergeConfigs(base, override);

		expect(result.hooks?.afterContainersReady).toBe(hook1);
		expect(result.hooks?.beforeServers).toBe(hook2);
	});

	it("deep merges options", () => {
		const base: DevConfig<
			{ postgres: ServiceConfig },
			Record<string, never>
		> = {
			projectPrefix: "myapp",
			services: { postgres: { port: 5432 } },
			options: { worktreeIsolation: true, verbose: true },
		};
		const override = {
			options: { verbose: false },
		};

		const result = mergeConfigs(base, override);

		expect(result.options?.worktreeIsolation).toBe(true);
		expect(result.options?.verbose).toBe(false);
	});

	it("override takes precedence for conflicting values", () => {
		const base = createValidConfig();
		const override = {
			services: {
				postgres: { port: 5433 },
			},
		};

		const result = mergeConfigs(base, override);

		expect(result.services.postgres.port).toBe(5433);
	});

	it("composes the shared env builders instead of replacing", () => {
		const base = defineDevConfig({
			projectPrefix: "myapp",
			services: { postgres: { port: 5432 } },
			env: () => ({ FROM_BASE: "1", SHARED: "base" }),
		});
		const override = {
			env: () => ({ FROM_OVERRIDE: "1", SHARED: "override" }),
		};

		const result = mergeConfigs(base, override);
		const ctx = {
			projectName: "myapp",
			localIp: "127.0.0.1",
			portOffset: 0,
			publicUrls: {},
			loopbackUrls: { postgres: "http://localhost:5432" },
			links: {},
		};

		expect(result.env?.({ postgres: 5432 }, { postgres: "" }, ctx)).toEqual({
			FROM_BASE: "1",
			FROM_OVERRIDE: "1",
			SHARED: "override",
		});
	});

	it("keeps optional groups undefined when neither side sets them", () => {
		const base: DevConfig<
			{ postgres: ServiceConfig },
			Record<string, never>
		> = {
			projectPrefix: "myapp",
			services: { postgres: { port: 5432 } },
		};

		const result = mergeConfigs(base, {});

		expect(result.apps).toBeUndefined();
		expect(result.env).toBeUndefined();
		expect(result.hooks).toBeUndefined();
		expect(result.options).toBeUndefined();
		expect(result.docker).toBeUndefined();
	});
});

describe("app envVars publicUrls typing", () => {
	it("infers publicUrls keys from expose:true services/apps", () => {
		const config = defineDevConfig({
			projectPrefix: "typed",
			services: {
				postgres: {
					port: 5432,
					expose: true,
					docker: {
						image: "postgres:16-alpine",
					},
				},
			},
			apps: {
				api: {
					port: 3000,
					devCommand: "bun run dev",
					expose: true,
					envVars: (_ports, _urls, { publicUrls }) => {
						const maybeApi: string | undefined = publicUrls.api;
						const maybePostgres: string | undefined = publicUrls.postgres;
						return {
							PUBLIC_API_URL: maybeApi ?? "",
							PUBLIC_POSTGRES_URL: maybePostgres ?? "",
						};
					},
				},
			},
		});

		expect(config.projectPrefix).toBe("typed");
	});

	it("omits services/apps that did not opt into expose", () => {
		const config = defineDevConfig({
			projectPrefix: "typed",
			services: {
				postgres: {
					port: 5432,
					docker: {
						image: "postgres:16-alpine",
					},
				},
			},
			apps: {
				api: {
					port: 3000,
					devCommand: "bun run dev",
					expose: true,
				},
				web: {
					port: 5173,
					devCommand: "bun run dev",
				},
			},
		});

		type PublicUrls = ComputedPublicUrls<
			typeof config.services,
			NonNullable<typeof config.apps>
		>;

		const exposedApi: string | undefined = ({} as PublicUrls).api;
		expect(exposedApi).toBeUndefined();

		// @ts-expect-error - postgres did not opt into expose
		void ({} as PublicUrls).postgres;
		// @ts-expect-error - web did not opt into expose
		void ({} as PublicUrls).web;
	});

	it("rejects *_PUBLIC_URL env names for non-exposed keys", () => {
		const config = defineDevConfig({
			projectPrefix: "typed",
			services: {
				postgres: service.postgres({ database: "typed" }),
			},
			apps: {
				api: {
					port: 3000,
					devCommand: "bun run dev",
					expose: true,
				},
				web: {
					port: 5173,
					devCommand: "bun run dev",
				},
			},
		});

		const apiPublicUrl: string | number | undefined = getEnvVar(
			config,
			"API_PUBLIC_URL",
		);
		expect(apiPublicUrl).toBeUndefined();

		// @ts-expect-error - web is not exposed, so WEB_PUBLIC_URL never exists
		getEnvVar(config, "WEB_PUBLIC_URL");
	});
});

describe("getEnvVar typing", () => {
	it("accepts shared computed env names and declared service env outputs", () => {
		const config = defineDevConfig({
			projectPrefix: "typed",
			services: {
				postgres: service.postgres({ database: "typed" }),
				nats: service.custom({
					port: 4222,
					env: {
						NATS_URL: "url",
					},
					docker: {
						image: "nats:2-alpine",
					},
				}),
			},
			apps: {
				api: {
					port: 3000,
					devCommand: "bun run api",
				},
				web: {
					port: 5173,
					devCommand: "bun run web",
				},
			},
		});

		const databaseUrl: string | number | undefined = getEnvVar(
			config,
			"DATABASE_URL",
		);
		const natsUrl: string | number | undefined = getEnvVar(config, "NATS_URL");
		const apiUrl: string | number | undefined = getEnvVar(config, "API_URL");
		const webPort: string | number | undefined = getEnvVar(config, "WEB_PORT");

		expect(databaseUrl).toBeDefined();
		expect(natsUrl).toBeDefined();
		expect(apiUrl).toBeDefined();
		expect(webPort).toBeDefined();
	});

	it("rejects unknown shared env names at compile time", () => {
		const config = defineDevConfig({
			projectPrefix: "typed",
			services: {
				postgres: service.postgres({ database: "typed" }),
			},
			apps: {
				api: {
					port: 3000,
					devCommand: "bun run api",
				},
			},
		});

		// @ts-expect-error - unknown shared env name
		getEnvVar(config, "MISSING_URL");
	});

	it("accepts overlay keys inferred from env and rejects unknown ones", () => {
		const config = defineDevConfig({
			projectPrefix: "typed",
			services: {
				postgres: service.postgres({ database: "typed" }),
			},
			apps: {
				api: {
					port: 3000,
					devCommand: "bun run api",
				},
				platform: {
					port: 5173,
					devCommand: "bun run web",
				},
			},
			env: (ports, urls) => ({
				VITE_PORT: ports.platform,
				VITE_API_URL: urls.api,
			}),
		});

		const vitePort: number = getEnvVar(config, "VITE_PORT");
		const viteApiUrl: string = getEnvVar(config, "VITE_API_URL");
		const caCerts: string | number | undefined = getEnvVar(
			config,
			"NODE_EXTRA_CA_CERTS",
		);
		const viteHosts: string | number | undefined = getEnvVar(
			config,
			"__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS",
		);

		expect(vitePort).toBeGreaterThan(0);
		expect(viteApiUrl).toMatch(/^http:\/\//);
		expect(caCerts).toBeUndefined();
		expect(viteHosts).toBeUndefined();

		// @ts-expect-error - overlay key was never declared
		getEnvVar(config, "NOT_A_REAL_VAR");
	});

	it("does not treat a wide EnvValues overlay as every string", () => {
		const config = defineDevConfig({
			projectPrefix: "typed",
			services: {
				postgres: service.postgres({ database: "typed" }),
			},
			apps: {
				api: {
					port: 3000,
					devCommand: "bun run api",
				},
			},
			env: (ports) =>
				({
					VITE_PORT: ports.postgres,
				}) as EnvValues,
		});

		const postgresPort: string | number | undefined = getEnvVar(
			config,
			"POSTGRES_PORT",
		);
		expect(postgresPort).toBeDefined();

		// @ts-expect-error - wide EnvValues must not unlock arbitrary names
		getEnvVar(config, "VITE_PORT");
	});
});

describe("defineDevConfig app dependency typing", () => {
	it("infers requiredServices and requiredApps from configured keys", () => {
		const config = defineDevConfig({
			projectPrefix: "typed",
			services: {
				postgres: {
					port: 5432,
				},
				redis: {
					port: 6379,
				},
			},
			apps: {
				api: {
					port: 3000,
					devCommand: "bun run api",
					requiredServices: ["postgres"],
				},
				expo: {
					port: 8081,
					devCommand: "bun run expo",
					requiredApps: ["api"],
					requiredServices: ["redis"],
				},
			},
		});

		expect(config.projectPrefix).toBe("typed");
	});

	// Each rejected config sits in a variable so the error lands on the call's
	// line: tsc reports a failed overload at the call, `bun check` at the
	// property, and one directive has to satisfy both.
	it("rejects unknown requiredApps at compile time", () => {
		const config = {
			projectPrefix: "typed",
			services: { postgres: { port: 5432 } },
			apps: {
				api: { port: 3000, devCommand: "bun run api" },
				web: {
					port: 5173,
					devCommand: "bun run web",
					requiredApps: ["missing"],
				},
			},
		} as const;
		// @ts-expect-error - "missing" is not a configured app
		defineDevConfig(config);
	});

	it("rejects unknown requiredServices at compile time", () => {
		const config = {
			projectPrefix: "typed",
			services: { postgres: { port: 5432 }, redis: { port: 6379 } },
			apps: {
				worker: {
					port: 3001,
					devCommand: "bun run worker",
					requiredServices: ["nats"],
				},
			},
		} as const;
		// @ts-expect-error - "nats" is not a configured service
		defineDevConfig(config);
	});
});

describe("defineDevConfig factory inference", () => {
	it("keeps app keys when defineDevConfig is returned from a factory", () => {
		function createConfig(e2e = false) {
			return defineDevConfig({
				projectPrefix: "typed",
				services: {
					postgres: service.postgres({ database: "typed" }),
					redis: service.redis(),
				},
				apps: {
					api: {
						port: 3000,
						expose: true,
						devCommand: "bun run api",
						requiredServices: ["postgres", "redis"],
					},
					platform: {
						port: 5173,
						expose: true,
						devCommand: "bun run web",
						requiredApps: ["api"],
					},
					expoApp: {
						port: 8081,
						devCommand: "bunx expo start",
						healthEndpoint: false,
						expose: true,
						requiredApps: ["api"],
						envVars: (_ports, _urls, { publicUrls }) => ({
							...(publicUrls.expoApp
								? { EXPO_PACKAGER_PROXY_URL: publicUrls.expoApp }
								: {}),
						}),
					},
				},
				env: (ports, urls, { publicUrls, localIp }) => ({
					VITE_API_URL: publicUrls.api ?? urls.api,
					VITE_PORT: ports.platform,
					EXPO_PUBLIC_API_URL:
						publicUrls.api ?? `http://${localIp}:${ports.api}`,
					...(e2e ? { E2E_TEST: "true" } : {}),
				}),
				options: e2e ? undefined : { hosts: true, primaryApp: "platform" },
			});
		}

		const config = createConfig();
		const apps = config.apps;
		expect(apps?.api.port).toBe(3000);
		expect(apps?.expoApp.port).toBe(8081);

		type Apps = NonNullable<typeof config.apps>;
		type _HasApi = Apps["api"];
		type _HasExpo = Apps["expoApp"];
		const apiPort: Apps["api"]["port"] = 3000;
		expect(apiPort).toBe(3000);

		// @ts-expect-error - "missing" is not a configured app
		const _missing: Apps["missing"] = apps?.api;
		void _missing;

		const vitePort: number = getEnvVar(config, "VITE_PORT");
		const viteApiUrl: string = getEnvVar(config, "VITE_API_URL");
		expect(vitePort).toBeGreaterThan(0);
		expect(viteApiUrl).toMatch(/^https?:\/\//);

		// @ts-expect-error - overlay key was never declared
		getEnvVar(config, "NOT_A_REAL_VAR");
	});
});

describe("validateConfig hosts", () => {
	it("accepts hosts: true", () => {
		const config = createValidConfig();
		config.options = { hosts: true };
		expect(validateConfig(config)).toEqual([]);
	});

	it("rejects an unknown primaryApp", () => {
		// A typed config rejects this at compile time; the runtime guard covers
		// configs loaded from disk, whose app keys are only known as strings.
		const config = createValidConfig() as AnyDevConfig;
		config.options = { hosts: true, primaryApp: "web" };
		expect(validateConfig(config)).toContain(
			'options.primaryApp "web" must match a configured app key',
		);
	});

	it("rejects a primaryApp that is not a configured app key at compile time", () => {
		const config = createValidConfig();
		// @ts-expect-error - "web" is not a configured app key
		config.options = { hosts: { primaryApp: "web" } };
		expect(config.options).toBeDefined();
	});

	it("rejects an invalid tld", () => {
		const config = createValidConfig();
		config.options = { hosts: { tld: "-bad" } };
		expect(
			validateConfig(config).some((error) => error.includes("hosts.tld")),
		).toBe(true);
	});
});

describe("checks, tasks and profiles", () => {
	const base = {
		projectPrefix: "shop",
		services: { postgres: { port: 5432 } },
		apps: { api: { port: 3000, devCommand: "bun dev" } },
	};

	it("accepts well-formed entries", () => {
		expect(
			validateConfig({
				...base,
				setupChecks: [{ name: "types", check: () => true, fix: "bun codegen" }],
				tasks: {
					"shop:seed": {
						command: "bun scripts/seed.ts",
						app: "api",
						cwd: "scripts",
						requiredServices: ["postgres"],
					},
				},
				profiles: { default: { apps: ["api"] } },
				preflight: [{ name: "login", apps: ["api"], run: () => {} }],
			}),
		).toEqual([]);
	});

	it("reports malformed shapes", () => {
		expect(
			validateConfig({
				...base,
				setupChecks: [{ name: "", check: "yes" }],
				tasks: { "bad name": { command: "" } },
				profiles: { empty: { apps: [] } },
			}),
		).toEqual([
			"setupChecks.0.name must be a nonempty string",
			"setupChecks.0.check must be a function",
			"tasks.bad name has an invalid name",
			"tasks.bad name.command must be a nonempty string",
			'profiles.empty.apps must be "all" or a nonempty array of app names',
		]);
	});

	it("accepts typecheck include and exclude lists", () => {
		expect(
			validateConfig({
				...base,
				typecheck: { include: ["scripts", "tools/*"], exclude: ["legacy"] },
			}),
		).toEqual([]);
		defineDevConfig({
			...base,
			typecheck: { include: ["scripts"] },
		});
	});

	it("reports malformed typecheck settings", () => {
		expect(
			validateConfig({
				...base,
				typecheck: {
					include: ["/abs/scripts", "../sibling", ""],
					exclude: "legacy",
					workspaces: ["x"],
				},
			}),
		).toEqual([
			"typecheck.workspaces is not an option (include, exclude, concurrency, groups, scripts)",
			"typecheck.include must be an array of paths or globs relative to the root",
			"typecheck.exclude must be an array of paths or globs relative to the root",
		]);
		expect(
			validateConfig({
				...base,
				typecheck: { include: ["/abs/scripts", "a/../../b"] },
			}),
		).toEqual([
			'typecheck.include: "/abs/scripts" must be relative to the root and stay inside it',
			'typecheck.include: "a/../../b" must be relative to the root and stay inside it',
		]);
	});

	it("accepts typecheck groups, check gates and predeploy settings", () => {
		expect(
			validateConfig({
				...base,
				typecheck: {
					concurrency: 2,
					groups: {
						web: { only: ["web"], rootConfig: false },
						rest: { exclude: ["apps/web"] },
					},
				},
				check: {
					gates: [
						{
							name: "i18n",
							command: "bun run i18n:check",
							when: ["**/locales/**"],
						},
						{ name: "codegen", command: "bun run gen --check", staged: false },
					],
					testCommand: "bun test --isolate",
					testExclude: ["**/e2e/**"],
					format: ["**/*.{ts,tsx,vue}"],
					docs: {
						paths: {
							exempt: [{ file: "**", path: "docs/adr", reason: "later" }],
						},
					},
				},
				predeploy: {
					environmentVars: ["APP_ENV"],
					seed: "bun run seed --allow-remote",
					retry: { attempts: 3, delayMs: 1000 },
					afterMigrate: () => {},
				},
			}),
		).toEqual([]);
	});

	it("reports malformed check and predeploy settings", () => {
		expect(
			validateConfig({
				...base,
				typecheck: { concurrency: 0, groups: { web: { only: "web" } } },
				check: {
					gates: [{ name: "", command: "x", when: ["/abs"] }],
					tests: true,
					format: "**/*.ts",
					docs: { paths: { exempt: [{ file: "a.md" }] } },
				},
				predeploy: {
					seed: false,
					retry: { attempts: -1 },
					afterSeed: "bun seed",
				},
			}),
		).toEqual([
			"typecheck.concurrency must be a positive integer",
			"typecheck.groups.web.only must be an array of workspaces",
			"check.tests is not an option (gates, testCommand, testExclude, testAlso, testDeferred, docs, format)",
			"check.format must be a boolean or a nonempty array of globs",
			"check.docs.paths.exempt.0.reason must be a nonempty string",
			"check.gates.0.name must be a nonempty string",
			'check.gates.0.when: "/abs" must be relative to the root and stay inside it',
			"predeploy.seed must be true or a nonempty command",
			"predeploy.afterSeed must be a function",
			"predeploy.retry.attempts must be a positive integer",
		]);
	});

	it("reports references to unknown apps and services", () => {
		expect(
			validateConfig({
				...base,
				tasks: {
					seed: {
						command: "x",
						app: "web",
						requiredServices: ["redis"],
						cwd: "../outside",
					},
				},
				profiles: { full: { apps: ["api", "web"] } },
			}),
		).toEqual([
			'tasks.seed.app "web" must match a configured app key',
			'tasks.seed requires unknown service "redis"',
			"tasks.seed.cwd cannot point outside the repository root.",
			'profiles.full includes unknown app "web"',
		]);
	});

	it("reports a preflight step naming an app that is not configured", () => {
		expect(
			validateConfig({
				...base,
				preflight: [{ name: "login", apps: ["api", "web"], run: () => {} }],
			}),
		).toEqual([
			'preflight "login" includes unknown app "web" (configured apps: api)',
		]);
		expect(
			validateConfig({
				...base,
				preflight: [{ name: "login", apps: "api", run: () => {} }],
			}),
		).toEqual(["preflight must be an array of { name, apps?, run }"]);
	});

	it("types task and profile keys against the config", () => {
		const withTask = {
			...base,
			tasks: { seed: { command: "x", app: "web" } },
		} as const;
		// @ts-expect-error - "web" is not a configured app
		defineDevConfig(withTask);
		const withProfile = {
			...base,
			profiles: { full: { apps: ["web"] } },
		} as const;
		// @ts-expect-error - "web" is not a configured app
		defineDevConfig(withProfile);
	});

	it("accepts profiles with env and/or secrets overrides and optional apps", () => {
		expect(
			validateConfig({
				...base,
				secrets: { projectId: "p1", environment: "local" },
				profiles: {
					local: {
						apps: ["api"],
						env: { MODE: "local" },
						secrets: { environment: "local" },
					},
					cloud: {
						env: () => ({ MODE: "cloud", EMULATOR: undefined }),
						secrets: [
							{ environment: "dev", path: "/backend" },
							{ environment: "prod", path: "/functions", only: ["UNLEASH_A"] },
						],
					},
					offline: { secrets: false },
					// The base config with nothing overridden.
					plain: {},
					described: { description: "every app" },
				},
			}),
		).toEqual([]);

		expect(
			validateConfig({
				...base,
				profiles: {
					badEnv: { env: { X: true } },
					badSecrets: { secrets: [] },
				},
			}),
		).toEqual([
			"profiles.badEnv.env.X must be a string or finite number",
			"profiles.badSecrets.secrets must be a nonempty array of secret scopes",
		]);
	});

	it("validates layered secrets scopes and seed.afterApps", () => {
		expect(
			validateConfig({
				...base,
				secrets: [
					{ projectId: "p1", environment: "dev", path: "/shared" },
					{ environment: "prod", path: "/flags", only: ["FLAG_A"] },
				],
				apps: {
					api: {
						port: 3000,
						devCommand: "bun dev",
						secrets: [
							{ path: "/api" },
							{ environment: "prod", path: "/functions", only: ["UNLEASH"] },
						],
					},
				},
				migrations: [
					{
						name: "m1",
						command: "bun migrate",
						secrets: [{ path: "/m1" }, { environment: "prod", only: ["K"] }],
					},
				],
				seed: {
					command: "bun seed",
					afterApps: ["api"],
					secrets: [{ path: "/seed" }, { environment: "prod", only: ["K"] }],
				},
			}),
		).toEqual([]);

		expect(
			validateConfig({
				...base,
				apps: {
					api: {
						port: 3000,
						devCommand: "bun dev",
						secrets: [{ path: "/api" }],
					},
				},
				seed: {
					command: "bun seed",
					afterApps: ["missing"],
				},
			}),
		).toEqual([
			'App "api" sets secrets without a projectId. Set apps.api.secrets.projectId, or secrets.projectId for every app.',
			"seed.afterApps must name configured apps",
		]);

		expect(
			validateConfig({
				...base,
				apps: {
					optional: { port: 3000, devCommand: "bun dev", essential: false },
					tunnelled: {
						port: 3001,
						devCommand: "bun dev",
						needsPublicUrls: true,
					},
					afterTunnel: {
						port: 3002,
						devCommand: "bun dev",
						startAfter: ["tunnelled"],
					},
				},
				seed: {
					command: "bun seed",
					afterApps: ["optional", "afterTunnel"],
				},
			}),
		).toEqual([
			'seed.afterApps cannot include "optional" because apps.optional.essential is false',
			'seed.afterApps cannot include "afterTunnel" because it waits for public URLs (needsPublicUrls); set seed.beforeApps: false or remove needsPublicUrls',
		]);

		// Non-blocking seed.afterApps may wait on a needsPublicUrls app.
		expect(
			validateConfig({
				...base,
				apps: {
					tunnelled: {
						port: 3001,
						devCommand: "bun dev",
						needsPublicUrls: true,
					},
				},
				seed: {
					command: "bun seed",
					afterApps: ["tunnelled"],
					beforeApps: false,
				},
			}),
		).toEqual([]);
	});
});

describe("disabled secrets", () => {
	it("accepts app opt-outs and an environment opt-out over incomplete scopes", () => {
		expect(
			validateConfig({
				projectPrefix: "offline",
				services: {},
				secrets: false,
				apps: { api: { port: 3000, devCommand: "true", secrets: {} } },
			}),
		).toEqual([]);
		expect(
			validateConfig({
				projectPrefix: "offline",
				services: {},
				apps: { api: { port: 3000, devCommand: "true", secrets: false } },
			}),
		).toEqual([]);
	});

	it("keeps a false override and permits explicitly re-enabling a base config", () => {
		const base = defineDevConfig({
			projectPrefix: "offline",
			services: {},
			secrets: { projectId: "p1" },
		});
		const disabled = mergeConfigs(base, { secrets: false });

		expect(disabled.secrets).toBe(false);
		expect(mergeConfigs(disabled, {}).secrets).toBe(false);
		expect(
			mergeConfigs(disabled, { secrets: { projectId: "p2" } }).secrets,
		).toEqual({ projectId: "p2" });
	});
});

describe("validateConfig actions", () => {
	const app = (actions: unknown): AnyDevConfig =>
		({
			projectPrefix: "myapp",
			services: {},
			apps: {
				shopify: {
					kind: "worker",
					devCommand: "shopify app dev",
					captures: { previewUrl: { pattern: /Preview: (\S+)/, as: "value" } },
					actions,
				},
			},
		}) as AnyDevConfig;

	it("accepts a key that opens one of the app's captures", () => {
		expect(
			validateConfig(app([{ key: "p", label: "preview", open: "previewUrl" }])),
		).toEqual([]);
	});

	it("rejects a built-in key, a duplicate and an unknown capture", () => {
		const errors = validateConfig(
			app([
				{ key: "o", label: "open", open: "previewUrl" },
				{ key: "p", label: "preview", open: "previewUrl" },
				{ key: "p", label: "again", open: "nope" },
			]),
		);
		expect(errors).toEqual([
			`apps.shopify.actions[0].key "o" is one of buncargo's own keys (o e r l q j k)`,
			`apps.shopify.actions[2].key "p" is declared twice`,
			`apps.shopify.actions[2].open "nope" is not one of apps.shopify.captures`,
		]);
	});
});

describe("validateConfig links and exportEnv", () => {
	it("accepts links with sibling relative paths, profile link overrides, and exportEnv", () => {
		expect(
			validateConfig({
				projectPrefix: "kanpla",
				services: {},
				links: {
					backend: {
						project: "kanpla-backend",
						path: "../backend",
						required: false,
						apps: ["core", "emails"],
						services: ["postgres"],
						onChange: "restart",
						profile: "local",
					},
				},
				apps: {
					api: {
						port: 3000,
						devCommand: "bun dev",
						restartOn: ["links.backend"],
					},
				},
				exportEnv: ["NEXT_PUBLIC_FIREBASE_CONFIG"],
				profiles: {
					cloud: { links: { backend: false } },
					full: {
						links: {
							backend: {
								required: true,
								apps: ["core"],
								onChange: "ignore",
								profile: "full",
							},
						},
					},
				},
			}),
		).toEqual([]);
	});

	it("rejects invalid link fields, unknown profile link names, and secret capture exports", () => {
		const errors = validateConfig({
			projectPrefix: "kanpla",
			services: {},
			links: {
				bad: {
					project: "Bad_Prefix",
					path: "",
					onChange: "bogus",
					profile: "",
					unknown: true,
				},
			},
			apps: {
				api: {
					port: 3000,
					devCommand: "bun dev",
					restartOn: ["links.unknownLink"],
					captures: {
						webhookSecret: {
							pattern: /secret=(\S+)/,
							as: "value",
							env: "WEBHOOK_SECRET",
							secret: true,
						},
					},
				},
			},
			exportEnv: ["WEBHOOK_SECRET"],
			profiles: {
				cloud: { links: { missing: false } },
			},
		});
		expect(errors).toContain(
			"links.bad.unknown is not an option (project, path, required, apps, services, onChange, profile)",
		);
		expect(errors).toContain(
			"links.bad.project must start with a letter and contain only lowercase letters, numbers, and hyphens",
		);
		expect(errors).toContain("links.bad.path must be a nonempty string");
		expect(errors).toContain(
			'links.bad.onChange must be "restart" or "ignore"',
		);
		expect(errors).toContain("links.bad.profile must be a nonempty string");
	});

	it("rejects unknown profile link references and secret capture exports semantically", () => {
		const errors = validateConfig({
			projectPrefix: "kanpla",
			services: {},
			links: {
				backend: { project: "kanpla-backend" },
			},
			apps: {
				api: {
					port: 3000,
					devCommand: "bun dev",
					restartOn: ["links.unknownLink"],
					captures: {
						webhookSecret: {
							pattern: /secret=(\S+)/,
							as: "value",
							env: "WEBHOOK_SECRET",
							secret: true,
						},
					},
				},
			},
			exportEnv: ["WEBHOOK_SECRET"],
			profiles: {
				cloud: { links: { missing: false } },
			},
		});
		expect(errors).toContain(
			'profiles.cloud.links includes unknown link "missing"',
		);
		expect(errors).toContain(
			'exportEnv cannot include "WEBHOOK_SECRET" because capture "api.webhookSecret" is marked secret',
		);
		expect(errors).toContain(
			'apps.api.restartOn "links.unknownLink" references unknown link "unknownLink"',
		);
	});
});
