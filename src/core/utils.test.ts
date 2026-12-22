import { describe, expect, it, spyOn } from "bun:test";
import { defineDevConfig } from "../config/define-config";
import { applyIntegrations } from "../config/integrations";
import { resolveApps, resolveServices } from "../config/resolve";
import { service } from "../docker-compose/services";
import { createDevEnvironment } from "../environment";
import type { AppConfig, HostsOptionsLike, ServiceConfig } from "../types";
import { planNamedHosts } from "./hosts/plan";
import {
	pidRouteOwners,
	routesFromPlan,
	upsertHostRoutes,
} from "./hosts/registry";
import { activateTailscaleServe } from "./hosts/tailscale-serve";
import { getOffsetClaimsPath } from "./offset-claims";
import { computeDevIdentity, findMonorepoRoot } from "./ports";
import * as registryFile from "./registry-file";
import { adoptLiveCaptures } from "./run-publish";
import { buildRunEntry, publishRun, readLiveRuns } from "./run-registry";
import { NOT_CI, useEnv, useTempHome, withEnv } from "./test-env.testing";
import { getEnvVar } from "./utils";

// Each test reads and writes the registry and claims of a home of its own.
useTempHome();

/**
 * A run of this checkout serving named hosts, as the registry records it:
 * what `getEnvVar` reads as the named URLs being live.
 */
async function withServingRun(
	config: HostsTestConfig,
	check: () => void,
	/** Only these plan entries' routes, by name; all of them when absent. */
	only?: string[],
): Promise<void> {
	await upsertHostRoutes(
		routesFromPlan(
			planFor(config).filter(
				(entry) => only === undefined || only.includes(entry.name),
			),
			{ root: findMonorepoRoot(), pid: process.pid },
		),
		{ owners: pidRouteOwners },
	);
	withEnv(NOT_CI, check);
}

/** The plan a run of this checkout serves, from the ports `getEnvVar` reports. */
interface HostsTestConfig {
	projectPrefix: string;
	services: Record<string, ServiceConfig>;
	apps?: Record<string, AppConfig>;
	options?: {
		hosts?: boolean | HostsOptionsLike;
		primaryApp?: string;
		worktreeIsolation?: boolean;
	};
}

function planFor(config: HostsTestConfig) {
	const root = findMonorepoRoot();
	const applied = applyIntegrations(config, { root });
	const identity = computeDevIdentity({
		projectPrefix: applied.projectPrefix,
		root,
		worktreeIsolation: applied.options?.worktreeIsolation,
	});
	const apps = (applied.apps ?? {}) as Record<string, AppConfig>;
	const ports = Object.fromEntries(
		Object.keys(apps).map((name) => [
			name,
			Number(getEnvVar(config as never, `${name.toUpperCase()}_PORT` as never)),
		]),
	);
	return planNamedHosts({
		projectPrefix: applied.projectPrefix,
		worktreeSuffix: identity.worktreeSuffix,
		root,
		apps: resolveApps(apps),
		services: resolveServices(applied.services),
		ports,
		hosts: applied.options?.hosts || true,
		primaryApp: applied.options?.primaryApp,
	});
}

describe("getEnvVar", () => {
	useEnv({ BUNCARGO_HOSTS: undefined, BUNCARGO_URL_HOST: undefined });

	it("returns shared computed env values and service-derived aliases", () => {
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
					envVars: (_ports, urls) => ({
						VITE_API_URL: urls.api,
					}),
				},
			},
		});

		const webPort = getEnvVar(config, "WEB_PORT");
		expect(typeof webPort).toBe("number");
		expect(webPort).toBeGreaterThanOrEqual(5173);
		expect(getEnvVar(config, "DATABASE_URL")).toMatch(
			/^postgresql:\/\/postgres:postgres@localhost:\d+\/typed$/,
		);
		expect(getEnvVar(config, "NATS_URL")).toMatch(/^http:\/\/localhost:\d+$/);
		expect(getEnvVar(config, "API_URL")).toMatch(/^http:\/\/localhost:\d+$/);
		expect(getEnvVar(config, "WEBLOCAL_URL")).toMatch(/^http:\/\//);
	});

	it("emits named HTTPS URLs when hosts are enabled", async () => {
		const config = defineDevConfig({
			projectPrefix: "serpier",
			services: {
				postgres: service.postgres({ database: "typed" }),
			},
			apps: {
				api: { port: 3000, devCommand: "bun run api" },
			},
			options: { hosts: true },
		});
		await withServingRun(config, () => {
			expect(getEnvVar(config, "API_URL")).toMatch(
				/^https:\/\/(?:[a-z0-9-]+\.)?api\.serpier\.localhost$/,
			);
			// Playwright and the Stripe CLI cannot use the named URL, so the
			// loopback address has to survive the rewrite alongside it.
			expect(getEnvVar(config, "API_LOOPBACK_URL")).toMatch(
				/^http:\/\/localhost:\d+$/,
			);
			expect(getEnvVar(config, "POSTGRES_LOOPBACK_URL")).toMatch(
				/^postgresql:\/\/postgres:postgres@localhost:\d+\/typed$/,
			);
		});
	});

	// A takeover that ended took one app's route with it, and every other app
	// of the run, still on its named URL, read localhost from its own config.
	it("names each app whose route is live, whatever the others' are", async () => {
		const config = defineDevConfig({
			projectPrefix: "serpier",
			services: {},
			apps: {
				api: { port: 3000, devCommand: "bun run api" },
				web: { port: 5173, devCommand: "bun run web" },
			},
			options: { hosts: true },
		});
		await withServingRun(config, () => {
			expect(getEnvVar(config, "WEB_URL")).toMatch(
				/^https:\/\/(?:[a-z0-9-]+\.)?web\.serpier\.localhost$/,
			);
			expect(getEnvVar(config, "API_URL")).toMatch(/^http:\/\/localhost:\d+$/);
		}, ["web"]);
	});

	// The plan alone handed a vite.config an https URL while the run was on
	// localhost:port, or with no run at all; `env` said localhost meanwhile.
	it("keeps localhost URLs while no run of the checkout serves its named hosts", () => {
		const config = defineDevConfig({
			projectPrefix: "serpier",
			services: {},
			apps: { api: { port: 3000, devCommand: "bun run api" } },
			options: { hosts: true },
		});
		expect(withEnv(NOT_CI, () => getEnvVar(config, "API_URL"))).toMatch(
			/^http:\/\/localhost:\d+$/,
		);
	});

	it("gives the primary app the bare hostname a run serves it on", async () => {
		const config = defineDevConfig({
			projectPrefix: "serpier",
			services: {},
			apps: {
				api: { port: 3000, devCommand: "bun run api" },
				web: { port: 5173, devCommand: "bun run web" },
			},
			options: { hosts: true, primaryApp: "web" },
		});
		await withServingRun(config, () => {
			expect(getEnvVar(config, "WEB_URL")).toMatch(
				/^https:\/\/(?:[a-z0-9-]+\.)?serpier\.localhost$/,
			);
			expect(getEnvVar(config, "WEB_URL")).not.toContain("web.");
			expect(getEnvVar(config, "API_URL")).toMatch(
				/^https:\/\/(?:[a-z0-9-]+\.)?api\.serpier\.localhost$/,
			);
		});
	});

	it("sees what the config's integrations add, like a run does", async () => {
		const config = defineDevConfig({
			projectPrefix: "serpier",
			services: {},
			apps: {
				api: { port: 3000, devCommand: "bun run api" },
				web: { port: 5173, devCommand: "bun run web" },
			},
			options: { hosts: true },
			// Shopify's sets its frontend as the primary app this way.
			integrations: [
				{
					name: "primary",
					config: (config) => ({
						...config,
						options: { ...config.options, primaryApp: "web" },
					}),
				},
			],
		});
		await withServingRun(config, () => {
			expect(getEnvVar(config, "WEB_URL")).not.toContain("web.");
		});
	});

	it("reads live loopback routes even in a Tailscale shell and scopes local policy to one profile", async () => {
		const config = defineDevConfig({
			projectPrefix: "serpier",
			services: {},
			apps: { api: { port: 3000, devCommand: "bun run api" } },
			options: { hosts: true },
			profiles: { login: { requireLocalHttps: true } },
		});
		process.env.BUNCARGO_HOSTS = "tailscale";
		process.env.BUNCARGO_URL_HOST = "box.example";
		await withServingRun(config, () => {
			expect(getEnvVar(config, "API_URL")).toMatch(/\.localhost$/);
			expect(getEnvVar(config, "API_URL", { profile: "login" })).toMatch(
				/\.localhost$/,
			);
			const local = createDevEnvironment(config, { profile: "login" });
			expect(local.hosts?.mode).toBe("loopback");
			expect(local.localIp).toBe("127.0.0.1");
			expect(local.urls.api).not.toContain("box.example");
			expect(
				local.buildEnvVars().__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS,
			).not.toBe("box.example");
			expect(createDevEnvironment(config).hosts?.mode).toBe("tailscale");
		});
		const env = createDevEnvironment(config, { profile: "login" });
		await expect(env.start({ watchdog: false })).rejects.toThrow(
			"requires local HTTPS",
		);
	});

	it("keeps localhost URLs when BUNCARGO_HOSTS=0", () => {
		process.env.BUNCARGO_HOSTS = "0";
		withEnv(NOT_CI, () => {
			const config = defineDevConfig({
				projectPrefix: "serpier",
				services: {
					postgres: service.postgres({ database: "typed" }),
				},
				apps: {
					api: { port: 3000, devCommand: "bun run api" },
				},
				options: { hosts: true },
			});
			expect(getEnvVar(config, "API_URL")).toMatch(/^http:\/\/localhost:\d+$/);
		});
	});

	it("emits the Tailscale URL a live run of the checkout serves, and the plain one before", async () => {
		process.env.BUNCARGO_HOSTS = "tailscale";
		const config = defineDevConfig({
			projectPrefix: "serpier",
			services: {},
			apps: { api: { port: 3000, devCommand: "bun run api" } },
			options: { hosts: true },
		});
		const port = Number(withEnv(NOT_CI, () => getEnvVar(config, "API_PORT")));
		expect(withEnv(NOT_CI, () => getEnvVar(config, "API_URL"))).toBe(
			`http://localhost:${port}`,
		);

		const host = "box.tail1234.ts.net";
		await activateTailscaleServe(
			{
				root: findMonorepoRoot(),
				pid: process.pid,
				apps: [{ name: "api", port }],
				blockPorts: [port],
				takeover: new Set(),
			},
			{
				cli: async (args) => ({
					exitCode: 0,
					stderr: "",
					stdout:
						args[0] === "status"
							? JSON.stringify({
									BackendState: "Running",
									CertDomains: [host],
									Self: {
										DNSName: `${host}.`,
										TailscaleIPs: ["100.64.0.9"],
									},
								})
							: args[1] === "status"
								? "{}"
								: "",
				}),
				probe: async () => undefined,
				ownersAlive: () => () => true,
			},
		);
		expect(withEnv(NOT_CI, () => getEnvVar(config, "API_URL"))).toBe(
			`https://${host}:${port + 20_000}`,
		);
		process.env.BUNCARGO_HOSTS = "loopback";
		expect(withEnv(NOT_CI, () => getEnvVar(config, "API_URL"))).toBe(
			`https://${host}:${port + 20_000}`,
		);
		expect(withEnv(NOT_CI, () => getEnvVar(config, "API_LOOPBACK_URL"))).toBe(
			`http://localhost:${port}`,
		);
	});
});

describe("getEnvVar against the run", () => {
	const config = defineDevConfig({
		projectPrefix: "parity",
		services: {},
		apps: {
			tunnel: {
				port: 4040,
				devCommand: "bun run tunnel",
				captures: {
					tunnelUrl: {
						pattern: /url=(\S+)/,
						as: "value",
						env: "PUBLIC_TUNNEL_URL",
					},
				},
			},
		},
		env: (_ports, _urls, ctx) => ({
			TUNNEL_CALLBACK: `${ctx.captured?.tunnelUrl}/callback`,
			WORKSPACE: ctx.workspaceId,
		}),
	});

	// A config.env callback reading captures or the workspace id answered
	// one thing inside an app's vite.config.ts and another in the run.
	it("answers captured env and the workspace id as the run gives them", async () => {
		const root = findMonorepoRoot();
		await publishRun({
			...buildRunEntry({
				sessionId: "parity",
				projectPrefix: "parity",
				projectName: "parity",
				root,
				isWorktree: false,
			}),
			captures: { tunnelUrl: "https://tunnel.example" },
		});
		const run = createDevEnvironment(config, { root });
		adoptLiveCaptures(run, await readLiveRuns());
		const vars: Record<string, string> = run.buildEnvVars();
		// The capture's env name and BUNCARGO_WORKSPACE_ID are not in the
		// config's typed names.
		const read = (name: string): unknown => getEnvVar(config, name as never);

		for (const name of [
			"PUBLIC_TUNNEL_URL",
			"TUNNEL_CALLBACK",
			"WORKSPACE",
			"BUNCARGO_WORKSPACE_ID",
		])
			expect(read(name)).toBe(vars[name]);
		expect(read("TUNNEL_CALLBACK")).toBe("https://tunnel.example/callback");
	});

	// A vite.config.ts asking for three names read offsets.json, env files and
	// routes three times.
	it("reads the port claims once for several names", () => {
		const claims = getOffsetClaimsPath();
		const reads = spyOn(registryFile, "readJsonDocumentSync");
		try {
			getEnvVar(config, "TUNNEL_PORT");
			getEnvVar(config, "TUNNEL_URL");
			getEnvVar(config, "WORKSPACE");
			const claimReads = reads.mock.calls.filter(([path]) => path === claims);
			expect(claimReads).toHaveLength(1);
		} finally {
			reads.mockRestore();
		}
	});
});
