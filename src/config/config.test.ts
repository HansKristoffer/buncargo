import { describe, expect, it } from "bun:test";
import { service } from "../docker-compose/services";
import type { AppConfig, DevConfig, ServiceConfig } from "../types";
import { assertValidConfig, validateConfig } from ".";
import { defineDevConfig } from "./define-config";
import { mergeConfigs } from "./merge-configs";

const valid = {
	projectPrefix: "myapp",
	services: { postgres: { port: 5432 } },
	apps: { api: { port: 3000, devCommand: "bun run dev" } },
};

const PREFIX_RULE =
	"projectPrefix must start with a letter and contain only lowercase letters, numbers, and hyphens";
const PORT_RULE = "must be an integer between 1 and 65535";
const HOST_RULE =
	'must be "127.0.0.1", "0.0.0.0" or "::": named URLs reach an app only on IPv4 loopback or a wildcard bind';
const webhookSecretApp = {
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
};

/**
 * Every validation error a config reports, as one patch over {@link valid}
 * and the exact list `validateConfig` returns for it (`[]`: accepted).
 */
const cases: [
	name: string,
	patch: Record<string, unknown>,
	errors: string[],
][] = [
	["the valid fixture", {}, []],

	// projectPrefix
	[
		"a missing projectPrefix",
		{ projectPrefix: "" },
		["projectPrefix is required"],
	],
	[
		"a projectPrefix starting with a number",
		{ projectPrefix: "1myapp" },
		[PREFIX_RULE],
	],
	["an uppercase projectPrefix", { projectPrefix: "MyApp" }, [PREFIX_RULE]],
	[
		"a projectPrefix with an underscore",
		{ projectPrefix: "my_app" },
		[PREFIX_RULE],
	],
	[
		"a projectPrefix of letters, numbers and hyphens",
		{ projectPrefix: "my-app-123" },
		[],
	],

	// services
	["empty services", { services: {} }, []],
	[
		"missing services, with a seed requiring one",
		{
			services: undefined,
			apps: undefined,
			seed: { command: "bun run seed", requiredServices: ["db"] },
		},
		["services must be an object (use {} for app-only configurations)"],
	],
	["a service without a host port", { services: { postgres: {} } }, []],
	[
		"service port 0",
		{ services: { postgres: { port: 0 } } },
		[`services.postgres.port ${PORT_RULE}`],
	],
	[
		"service port 65536",
		{ services: { postgres: { port: 65536 } } },
		[`services.postgres.port ${PORT_RULE}`],
	],
	[
		"two services deriving one env alias",
		{
			services: {
				primary: service.custom({
					port: 5432,
					env: { DATABASE_URL: "url" },
					docker: { image: "postgres:16-alpine" },
				}),
				replica: service.custom({
					port: 5433,
					env: { DATABASE_URL: "url" },
					docker: { image: "postgres:16-alpine" },
				}),
			},
		},
		[
			'Derived env var "DATABASE_URL" is declared by multiple services (primary, replica). Rename one of them or use explicit service.env mappings.',
		],
	],
	[
		"service env from an unconfigured secondaryPort",
		{
			services: {
				clickhouse: service.custom({
					port: 8123,
					env: { CLICKHOUSE_TCP_PORT: "secondaryPort" },
					docker: { image: "clickhouse/clickhouse-server:24-alpine" },
				}),
			},
		},
		[
			'Service "clickhouse" declares env "CLICKHOUSE_TCP_PORT" from secondaryPort but no secondaryPort is configured.',
		],
	],
	[
		"an out-of-range secondaryPort, once",
		{ services: { postgres: { port: 5432, secondaryPort: 70000 } } },
		[`services.postgres.secondaryPort ${PORT_RULE}`],
	],
	[
		"an unknown depends_on of a required service, once",
		{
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
		},
		['Service "postgres" depends on unknown Compose service "cache"'],
	],
	[
		"raw Compose extensions",
		{
			services: {
				postgres: {
					port: 5432,
					docker: { image: "postgres", "x-vendor": { arbitrary: true } },
				},
			},
		},
		[],
	],
	[
		"browsable rejected on jobs and portless services",
		{
			services: {
				migrator: {
					kind: "job",
					rerun: "always",
					browsable: true,
					docker: { image: "alpine", command: ["true"] },
				},
				worker: {
					browsable: true,
					docker: { image: "alpine", command: ["sleep", "infinity"] },
				},
			},
		},
		[
			'Job "migrator" cannot set browsable',
			'Portless service "worker" uses process state readiness and cannot expose a host endpoint',
		],
	],
	[
		"nested shapes of the wrong type, with field paths",
		{
			services: { postgres: null },
			apps: { web: { port: 3000, requiredApps: 1 } },
			seed: false,
			migrations: [null],
		},
		[
			"services.postgres must be an object",
			"apps.web.requiredApps must be an array of nonempty strings",
			"seed must be an object",
			"migrations.0 must be an object",
		],
	],

	// apps
	[
		"an app without a devCommand",
		{ apps: { api: { port: 3000 } } },
		['App "api" must have a devCommand'],
	],
	[
		"an app without a port",
		{ apps: { api: { devCommand: "bun run dev" } } },
		[`apps.api.port ${PORT_RULE}`],
	],
	...[Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 1.5, 65536, "3000"].map(
		(port): (typeof cases)[number] => [
			`app port ${String(port)}`,
			{ apps: { web: { port, devCommand: false } } },
			[`apps.web.port ${PORT_RULE}`],
		],
	),
	[
		"an app requiring an unknown service",
		{
			apps: {
				api: {
					port: 3000,
					devCommand: "bun run dev",
					requiredServices: ["redis"],
				},
			},
		},
		['App "api" requires unknown service "redis"'],
	],
	[
		"an app requiring an unknown app",
		{
			apps: {
				expo: { port: 8081, devCommand: "bun run expo", requiredApps: ["api"] },
			},
		},
		['App "expo" requires unknown app "api"'],
	],
	[
		"devCommand: false and healthEndpoint: false",
		{
			apps: { metro: { port: 8081, devCommand: false, healthEndpoint: false } },
		},
		[],
	],
	[
		"two interactive apps",
		{
			apps: {
				api: { port: 3000, devCommand: "bun run api", interactive: true },
				expo: { port: 8081, devCommand: "bun run expo", interactive: true },
			},
		},
		["Only one app may set interactive: true. Found: api, expo"],
	],
	[
		"a requiredApps cycle",
		{
			apps: {
				api: { port: 3000, devCommand: "bun run api", requiredApps: ["expo"] },
				expo: { port: 8081, devCommand: "bun run expo", requiredApps: ["api"] },
			},
		},
		["Circular requiredApps dependency: api -> expo -> api"],
	],
	[
		"startAfter an unknown app",
		{
			apps: {
				api: { port: 3000, devCommand: "bun run dev", startAfter: ["web"] },
			},
		},
		['App "api" starts after unknown app "web"'],
	],
	[
		"startAfter itself",
		{
			apps: {
				api: { port: 3000, devCommand: "bun run dev", startAfter: ["api"] },
			},
		},
		["Circular startAfter dependency: api -> api"],
	],
	[
		"a startAfter cycle",
		{
			apps: {
				api: { port: 3000, devCommand: "bun run dev", startAfter: ["web"] },
				web: { port: 3001, devCommand: "bun run dev", startAfter: ["api"] },
			},
		},
		["Circular startAfter dependency: api -> web -> api"],
	],
	["no apps", { apps: undefined }, []],
	[
		"a top-level env overlay",
		{
			env: (_ports: unknown, urls: { postgres: string }) => ({
				VITE_API_URL: urls.postgres,
			}),
		},
		[],
	],
	[
		"staticEnv",
		{
			apps: {
				api: {
					port: 3000,
					devCommand: "bun run dev",
					staticEnv: { SECRETS_ENV: "dev" },
				},
			},
		},
		[],
	],
	[
		"a secondary port another app uses",
		{
			services: { postgres: { port: 5432, secondaryPort: 3000 } },
			apps: { postgresSecondary: { port: 3000, devCommand: false } },
		},
		[
			"apps.postgresSecondary conflicts with services.postgres.secondaryPort in the computed ports/URLs namespace",
			"apps.postgresSecondary.port duplicates port 3000 used by services.postgres.secondaryPort",
		],
	],
	[
		"an app named like a service",
		{ apps: { postgres: { port: 3000, devCommand: false } } },
		[
			"apps.postgres conflicts with services.postgres in the computed ports/URLs namespace",
		],
	],
	...[Number.NaN, Number.POSITIVE_INFINITY, -1, 0, "100"].map(
		(healthTimeout): (typeof cases)[number] => [
			`health timeout ${String(healthTimeout)}`,
			{ apps: { web: { port: 3000, devCommand: false, healthTimeout } } },
			[
				"apps.web.healthTimeout must be a finite positive duration in milliseconds",
			],
		],
	),
	...[Number.NaN, -1, 0, "60000"].map((stopGraceMs): (typeof cases)[number] => [
		`stop grace ${String(stopGraceMs)}`,
		{ apps: { web: { port: 3000, devCommand: false, stopGraceMs } } },
		["apps.web.stopGraceMs must be a finite positive duration in milliseconds"],
	]),
	[
		"extra ports overlapping another port or on a worker",
		{
			apps: {
				web: { port: 3000, devCommand: "next dev" },
				emulators: { port: 4000, extraPorts: [9099, 5432], devCommand: "x" },
				jobs: { kind: "worker", extraPorts: [9300], devCommand: "x" },
			},
		},
		[
			"apps.emulators.extraPorts[1] duplicates port 5432 used by services.postgres.port",
			'Worker "jobs" cannot set extraPorts',
		],
	],
	[
		"a worker without a devCommand",
		{ apps: { jobs: { kind: "worker" } } },
		['App "jobs" must have a devCommand'],
	],
	[
		"a worker with devCommand: false",
		{ apps: { jobs: { kind: "worker", devCommand: false } } },
		['Worker "jobs" requires a devCommand'],
	],
	[
		"app hosts that named URLs cannot reach",
		{
			apps: {
				admin: { port: 3000, devCommand: "next dev", host: "127.0.0.1" },
				all: { port: 3001, devCommand: "x", host: "::" },
				v6: { port: 3002, devCommand: "x", host: "::1" },
				lan: { port: 3003, devCommand: "x", host: "192.168.1.20" },
				jobs: { kind: "worker", host: "127.0.0.1", devCommand: "x" },
			},
		},
		[
			`apps.v6.host ${HOST_RULE}`,
			`apps.lan.host ${HOST_RULE}`,
			'Worker "jobs" cannot set host',
		],
	],

	// service and app keys
	[
		"two service keys that spell one env name",
		{
			services: {
				"my-db": service.postgres({ port: 5432 }),
				my_db: service.postgres({ port: 5433 }),
			},
			apps: { "web-admin": { port: 3000, devCommand: "bun run dev" } },
		},
		[
			"services.my-db and services.my_db share the env name MY_DB (MY_DB_PORT, MY_DB_URL): rename one of them",
		],
	],
	[
		"a service and an app whose keys differ only by a hyphen",
		{
			services: { web_admin: { port: 5432, docker: { image: "nginx:1" } } },
			apps: { "web-admin": { port: 3000, devCommand: "bun run dev" } },
		},
		[
			"services.web_admin and apps.web-admin share the env name WEB_ADMIN (WEB_ADMIN_PORT, WEB_ADMIN_URL): rename one of them",
		],
	],

	// docker
	[
		"an absolute docker.generatedFile",
		{ docker: { generatedFile: "/tmp/docker-compose.yml" } },
		["docker.generatedFile must be a relative path inside the repo."],
	],
	[
		"a docker.generatedFile outside the repo",
		{ docker: { generatedFile: "../docker-compose.yml" } },
		["docker.generatedFile cannot point outside the repository root."],
	],
	...(["docker", "apple", "auto"] as const).map(
		(runtime): (typeof cases)[number] => [
			`docker.runtime "${runtime}"`,
			{ docker: { runtime } },
			[],
		],
	),
	[
		"an unknown docker.runtime",
		{ docker: { runtime: "podman" } },
		['docker.runtime "podman" is invalid. Use "docker", "apple", "auto".'],
	],
	[
		"a relative docker.binary",
		{ docker: { binary: "bin/container" } },
		["docker.binary must be an absolute path to a runtime binary."],
	],
	[
		"a non-preset service without a docker definition",
		{ services: { nats: { port: 4222 } } },
		[
			'Service "nats" needs docker: a preset (docker: service.postgres(), or a key named after one: postgres, redis, clickhouse, mailpit, typesense, minio) or a raw Compose definition.',
		],
	],
	[
		"two services with one compose name",
		{
			services: {
				postgres: { port: 5432, serviceName: "database" },
				shadow: {
					port: 5433,
					serviceName: "database",
					docker: { image: "postgres:16-alpine" },
				},
			},
		},
		[
			'Duplicate compose service name "database". Use unique serviceName values.',
		],
	],

	// prisma
	[
		"an unknown prisma.service",
		{ prisma: { service: "redis" } },
		['prisma.service "redis" must match a configured service key'],
	],
	[
		"an absolute prisma.cwd",
		{ prisma: { cwd: "/tmp/prisma" } },
		["prisma.cwd must be a relative path inside the repo."],
	],
	[
		"a prisma.cwd outside the repo",
		{ prisma: { cwd: "../prisma" } },
		["prisma.cwd cannot point outside the repository root."],
	],

	// options
	[
		"a whitespace envFile path",
		{ options: { envFile: { path: "   " } } },
		["options.envFile.path must be a nonempty path"],
	],
	[
		"one envFile target listed twice",
		{ options: { envFile: ["apps/web/.env", { path: "./apps/web/.env" }] } },
		['options.envFile lists "./apps/web/.env" twice'],
	],
	["hosts: true", { options: { hosts: true } }, []],
	[
		"an unknown primaryApp",
		{ options: { hosts: true, primaryApp: "web" } },
		['options.primaryApp "web" must match a configured app key'],
	],
	[
		"a primaryApp with no apps",
		{ apps: undefined, options: { primaryApp: "web", hosts: true } },
		['options.primaryApp "web" must match a configured app key'],
	],
	[
		"an invalid hosts.tld",
		{ options: { hosts: { tld: "-bad" } } },
		[
			'hosts.tld "-bad" is not a valid DNS name. Each label must be lowercase letters, digits, and interior hyphens, 253 characters in all.',
		],
	],

	// checks, tasks and profiles
	[
		"well-formed checks, tasks, profiles and preflight",
		{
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
		},
		[],
	],
	[
		"malformed checks, tasks and profiles",
		{
			setupChecks: [{ name: "", check: "yes" }],
			tasks: { "bad name": { command: " " } },
			profiles: { empty: { apps: [] } },
		},
		[
			"setupChecks.0.name must be a nonempty string",
			"setupChecks.0.check must be a function",
			"tasks.bad name has an invalid name",
			"tasks.bad name.command must be a nonempty string",
			'profiles.empty.apps must be "all" or a nonempty array of app names',
		],
	],
	[
		"typecheck include and exclude lists",
		{ typecheck: { include: ["scripts", "tools/*"], exclude: ["legacy"] } },
		[],
	],
	[
		"malformed typecheck settings",
		{
			typecheck: {
				include: ["/abs/scripts", "../sibling", ""],
				exclude: "legacy",
				workspaces: ["x"],
			},
		},
		[
			"typecheck.workspaces is not an option (include, exclude, concurrency, groups, scripts)",
			"typecheck.include must be an array of paths or globs relative to the root",
			"typecheck.exclude must be an array of paths or globs relative to the root",
		],
	],
	[
		"typecheck includes outside the root",
		{ typecheck: { include: ["/abs/scripts", "a/../../b"] } },
		[
			'typecheck.include: "/abs/scripts" must be relative to the root and stay inside it',
			'typecheck.include: "a/../../b" must be relative to the root and stay inside it',
		],
	],
	[
		"typecheck groups, check gates and predeploy settings",
		{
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
		},
		[],
	],
	[
		"malformed check and predeploy settings",
		{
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
		},
		[
			"typecheck.concurrency must be a positive integer",
			"typecheck.groups.web.only must be an array of workspaces",
			"check.tests is not an option (gates, testCommand, testExclude, testAlso, testDeferred, docs, format)",
			"check.format must be a boolean or a nonempty array of globs",
			"check.docs.paths.exempt.0.reason must be a nonempty string",
			"check.gates.0.name must be a nonempty string",
			'check.gates.0.when: "/abs" must be relative to the root and stay inside it',
			"predeploy.afterSeed must be a function",
			"predeploy.seed must be true or a nonempty command",
			"predeploy.retry.attempts must be a positive integer",
		],
	],
	[
		"tasks and profiles naming unknown apps and services",
		{
			tasks: {
				seed: {
					command: "x",
					app: "web",
					requiredServices: ["redis"],
					cwd: "../outside",
				},
			},
			profiles: { full: { apps: ["api", "web"] } },
		},
		[
			'tasks.seed.app "web" must match a configured app key',
			'tasks.seed requires unknown service "redis"',
			"tasks.seed.cwd cannot point outside the repository root.",
			'profiles.full includes unknown app "web"',
		],
	],
	[
		"a preflight step naming an unknown app",
		{ preflight: [{ name: "login", apps: ["api", "web"], run: () => {} }] },
		['preflight "login" includes unknown app "web" (configured apps: api)'],
	],
	[
		"a preflight step whose apps is not an array",
		{ preflight: [{ name: "login", apps: "api", run: () => {} }] },
		["preflight must be an array of { name, apps?, run }"],
	],
	[
		"profiles with env and secrets overrides and optional apps",
		{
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
		},
		[],
	],
	[
		"profiles with a malformed env or secrets override",
		{ profiles: { badEnv: { env: { X: true } }, badSecrets: { secrets: [] } } },
		[
			"profiles.badEnv.env.X must be a string or finite number",
			"profiles.badSecrets.secrets must be a nonempty array of secret scopes",
		],
	],
	[
		"unknown keys and wrong types in captures, watch, secrets, tasks and profiles",
		{
			services: {},
			secrets: { projectId: "p", only: "API_KEY" },
			apps: {
				web: {
					port: 3000,
					devCommand: "bun run dev",
					captures: {
						token: {
							pattern: /t: (\S+)/,
							as: "value",
							secret: "yes",
							envv: "X",
						},
					},
					watch: { paths: ["src"], debounce: 100 },
					secrets: { exclude: [""] },
				},
			},
			tasks: { gen: { command: "bun gen", requiredService: ["db"] } },
			profiles: { full: { apps: ["web"], app: "web" } },
		},
		[
			"apps.web.secrets.exclude must be an array of secret names",
			"apps.web.watch.debounce is not an option (paths, ignore, debounceMs)",
			"apps.web.captures.token.envv is not an option (pattern, as, label, env, secret)",
			"apps.web.captures.token.secret must be a boolean",
			"secrets.only must be an array of secret names",
			"tasks.gen.requiredService is not an option (command, description, app, secrets, egressGuard, cwd, requiredServices, onAppReady, watch)",
			"profiles.full.app is not an option (requireLocalHttps, apps, description, env, secrets, links, egressGuard, tasks, integrations)",
		],
	],
	[
		"reactive tasks with empty triggers",
		{
			services: {},
			tasks: {
				emptyTrigger: { command: "bun gen", onAppReady: [] },
				badWatch: { command: "bun gen", watch: { paths: [] } },
			},
		},
		[
			"tasks.emptyTrigger.onAppReady must be a nonempty array of app names",
			"tasks.badWatch.watch.paths must be a nonempty array of paths",
		],
	],
	[
		"reactive tasks naming unknown or port-only apps, or colliding with an app, a service or a log",
		{
			services: { postgres: service.postgres() },
			apps: {
				api: { port: 3000, devCommand: "bun run dev" },
				portOnly: { port: 3001, devCommand: false },
			},
			tasks: {
				unknownApp: { command: "bun gen", onAppReady: ["missing"] },
				portOnlyDep: { command: "bun gen", onAppReady: ["portOnly"] },
				api: { command: "bun gen", onAppReady: ["api"] },
				postgres: { command: "bun gen", watch: { paths: ["src"] } },
				seed: { command: "bun gen", watch: { paths: ["src"] } },
			},
		},
		[
			'tasks.unknownApp.onAppReady includes unknown app "missing"',
			'tasks.portOnlyDep.onAppReady references port-only app "portOnly" (devCommand: false), which buncargo does not spawn',
			'Reactive task "api" shares a name with apps.api; rename the task so its TUI pane and log file stay distinct.',
			'Reactive task "postgres" shares a name with services.postgres; rename the task so its TUI pane and log file stay distinct.',
			'Reactive task "seed" uses a reserved log name; rename the task.',
		],
	],
	[
		"a task's egressGuard that is not a boolean",
		{ tasks: { typo: { command: "x", egressGuard: "yes" } } },
		["tasks.typo.egressGuard must be a boolean"],
	],
	[
		"task secrets override accepts false or a valid scope and rejects invalid shapes",
		{
			secrets: { projectId: "p" },
			tasks: {
				offline: { command: "x", secrets: false },
				scoped: { command: "x", secrets: { path: "/cli" } },
				bad: { command: "x", secrets: { only: "NOPE" } },
			},
		},
		["tasks.bad.secrets.only must be an array of secret names"],
	],
	[
		"a task behind an egressGuard the config lacks",
		{ tasks: { parity: { command: "bun parity", egressGuard: true } } },
		[
			"tasks.parity.egressGuard needs a top-level egressGuard to run behind; add egressGuard: { allow: [...] } to dev.config.ts",
		],
	],
	[
		"a task behind the config's egressGuard",
		{
			egressGuard: { allow: [] },
			tasks: { parity: { command: "bun parity", egressGuard: true } },
		},
		[],
	],

	// secrets and seeding
	[
		"layered secrets scopes and seed.afterApps",
		{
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
		},
		[],
	],
	[
		"app secrets without a projectId, and seed.afterApps naming an unknown app",
		{
			apps: {
				api: { port: 3000, devCommand: "bun dev", secrets: [{ path: "/api" }] },
			},
			seed: { command: "bun seed", afterApps: ["missing"] },
		},
		[
			'App "api" sets secrets without a projectId. Set apps.api.secrets.projectId, or secrets.projectId for every app.',
			'seed.afterApps includes unknown app "missing"',
		],
	],
	[
		"a migration and a seed without a command",
		{ migrations: [{ name: "m1" }], seed: {} },
		[
			"seed.command must be a nonempty string",
			"migrations.0.command must be a nonempty string",
		],
	],
	[
		"a migration and a seed requiring unknown services",
		{
			migrations: [{ name: "m1", command: "x", requiredServices: ["redis"] }],
			seed: { command: "x", requiredServices: ["postgres", "minio"] },
		},
		[
			'migrations.0 requires unknown service "redis"',
			'seed requires unknown service "minio"',
		],
	],
	[
		"seed.afterApps naming a non-essential app or one waiting for public URLs",
		{
			apps: {
				optional: { port: 3000, devCommand: "bun dev", essential: false },
				tunnelled: { port: 3001, devCommand: "bun dev", needsPublicUrls: true },
				afterTunnel: {
					port: 3002,
					devCommand: "bun dev",
					startAfter: ["tunnelled"],
				},
			},
			seed: { command: "bun seed", afterApps: ["optional", "afterTunnel"] },
		},
		[
			'seed.afterApps cannot include "optional" because apps.optional.essential is false',
			'seed.afterApps cannot include "afterTunnel" because it waits for public URLs (needsPublicUrls); set seed.beforeApps: false or remove needsPublicUrls',
		],
	],
	[
		"a non-blocking seed.afterApps waiting on a needsPublicUrls app",
		{
			apps: {
				tunnelled: { port: 3001, devCommand: "bun dev", needsPublicUrls: true },
			},
			seed: {
				command: "bun seed",
				afterApps: ["tunnelled"],
				beforeApps: false,
			},
		},
		[],
	],
	[
		"secrets: false over an app's incomplete scope",
		{
			services: {},
			secrets: false,
			apps: { api: { port: 3000, devCommand: "true", secrets: {} } },
		},
		[],
	],
	[
		"an app's secrets: false",
		{
			services: {},
			apps: { api: { port: 3000, devCommand: "true", secrets: false } },
		},
		[],
	],

	// actions
	...(
		[
			[
				"an action key that opens one of the app's captures",
				[{ key: "p", label: "preview", open: "previewUrl" }],
				[],
			],
			[
				"action keys that are built in, duplicated or open an unknown capture",
				[
					{ key: "o", label: "open", open: "previewUrl" },
					{ key: "p", label: "preview", open: "previewUrl" },
					{ key: "p", label: "again", open: "nope" },
				],
				[
					`apps.shopify.actions[0].key "o" is one of buncargo's own keys (o e r l q j k)`,
					`apps.shopify.actions[2].key "p" is declared twice`,
					`apps.shopify.actions[2].open "nope" is not one of apps.shopify.captures`,
				],
			],
		] as const
	).map(([name, actions, errors]): (typeof cases)[number] => [
		name,
		{
			services: {},
			apps: {
				shopify: {
					kind: "worker",
					devCommand: "shopify app dev",
					captures: { previewUrl: { pattern: /Preview: (\S+)/, as: "value" } },
					actions,
				},
			},
		},
		[...errors],
	]),
	[
		"an action key declared by two apps",
		{
			services: {},
			apps: Object.fromEntries(
				["shopify", "worker"].map((name) => [
					name,
					{
						kind: "worker",
						devCommand: "dev",
						captures: { [`${name}Url`]: { pattern: /x/, as: "value" } },
						actions: [{ key: "p", label: "preview", open: `${name}Url` }],
					},
				]),
			),
		},
		['Action key "p" is declared by both shopify and worker'],
	],

	// links and exportEnv
	[
		"links with sibling paths, profile link overrides and exportEnv",
		{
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
		},
		[],
	],
	[
		"invalid link fields",
		{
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
			apps: { api: webhookSecretApp },
			exportEnv: ["WEBHOOK_SECRET"],
			profiles: { cloud: { links: { missing: false } } },
		},
		[
			"links.bad.unknown is not an option (project, path, required, apps, services, onChange, profile)",
			"links.bad.project must start with a letter and contain only lowercase letters, numbers, and hyphens",
			"links.bad.path must be a nonempty string",
			'links.bad.onChange must be "restart" or "ignore"',
			"links.bad.profile must be a nonempty string",
		],
	],
	[
		"unknown profile links and restartOn links, and an exported secret capture",
		{
			services: {},
			links: { backend: { project: "kanpla-backend" } },
			apps: { api: webhookSecretApp },
			exportEnv: ["WEBHOOK_SECRET"],
			profiles: { cloud: { links: { missing: false } } },
		},
		[
			'apps.api.restartOn "links.unknownLink" references unknown link "unknownLink"',
			'profiles.cloud.links includes unknown link "missing"',
			'exportEnv cannot include "WEBHOOK_SECRET" because capture "api.webhookSecret" is marked secret',
		],
	],
	[
		"warmTiming, warmSlot and migrations[].check options",
		{
			apps: {
				web: {
					port: 3000,
					devCommand: "bun dev",
					warm: [{ path: "/login", timing: "immediate" }, "/dashboard"],
					warmTiming: "after-seed",
					warmSlot: true,
				},
			},
			migrations: [
				{
					name: "custom",
					command: "bun migrate",
					check: () => true,
				},
			],
		},
		[],
	],
	[
		"invalid warm object entry rejected",
		{
			apps: {
				web: {
					port: 3000,
					devCommand: "bun dev",
					warm: [{ path: "no-slash", timing: "immediate" }],
				},
			},
		},
		[
			'apps.web.warm must be an array of paths starting with "/" or { path, timing?: "immediate" | "after-seed" }',
		],
	],
	[
		"invalid warmTiming and non-function migration check",
		{
			apps: {
				web: {
					port: 3000,
					devCommand: "bun dev",
					warmTiming: "later",
				},
			},
			migrations: [
				{
					name: "custom",
					command: "bun migrate",
					check: "yes",
				},
			],
		},
		[
			'apps.web.warmTiming must be "immediate" or "after-seed"',
			"migrations.0.check must be a function",
		],
	],
	[
		"warmTiming and warmSlot rejected on worker apps",
		{
			apps: {
				worker: {
					kind: "worker",
					devCommand: "bun worker",
					warmTiming: "immediate",
					warmSlot: true,
				},
			},
		},
		[
			'Worker "worker" cannot set warmTiming',
			'Worker "worker" cannot set warmSlot',
		],
	],
];

describe("validateConfig", () => {
	it.each(cases)("%s", (_name, patch, errors) => {
		expect(validateConfig({ ...valid, ...patch })).toEqual(errors);
	});

	it.each([null, undefined, [], 4, "config"].map((input) => [input]))(
		"rejects outer shape %j",
		(input) => {
			expect(() => assertValidConfig(input)).toThrow("Invalid dev config:");
		},
	);
});

describe("mergeConfigs", () => {
	it("merges each group key by key, the override winning a key both set", () => {
		const hook1 = async () => {};
		const hook2 = async () => {};
		const base: DevConfig<
			Record<string, ServiceConfig>,
			Record<string, AppConfig>
		> = {
			projectPrefix: "deps",
			services: { postgres: { port: 5432 }, redis: { port: 6379 } },
			apps: {
				api: {
					port: 3000,
					devCommand: "bun run api",
					requiredServices: ["postgres", "redis"],
				},
			},
			hooks: { afterContainersReady: hook1 },
			options: { worktreeIsolation: true, verbose: true },
		};

		const result = mergeConfigs(base, {
			projectPrefix: "newapp",
			services: { postgres: { port: 5433 }, cache: { port: 6380 } },
			apps: {
				expo: { port: 8081, devCommand: "bun run expo", requiredApps: ["api"] },
			},
			hooks: { beforeServers: hook2 },
			options: { verbose: false },
		});

		expect(result.projectPrefix).toBe("newapp");
		expect(result.services).toEqual({
			postgres: { port: 5433 },
			redis: { port: 6379 },
			cache: { port: 6380 },
		});
		expect(result.apps?.api).toEqual(base.apps?.api);
		expect(result.apps?.expo).toEqual({
			port: 8081,
			devCommand: "bun run expo",
			requiredApps: ["api"],
		});
		expect(result.hooks?.afterContainersReady).toBe(hook1);
		expect(result.hooks?.beforeServers).toBe(hook2);
		expect(result.options?.worktreeIsolation).toBe(true);
		expect(result.options?.verbose).toBe(false);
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

	it("keeps a false secrets override and permits explicitly re-enabling a base config", () => {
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
