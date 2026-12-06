import { describe, expect, it } from "bun:test";
import { expo } from "../expo";
import type { BuncargoIntegration, IntegrationConfig } from "../types";
import { applyIntegrations, applyProfileIntegrations } from "./integrations";
import { mergeConfigs } from "./merge-configs";
import { resolveApp } from "./resolve";
import { validateConfig } from "./validate-config";

const base: IntegrationConfig = {
	projectPrefix: "shop",
	services: {},
	apps: { api: { port: 3000, devCommand: "bun dev" } },
};

function adding(name: string, app: string): BuncargoIntegration {
	return {
		name,
		config: (config) =>
			mergeConfigs(config, {
				apps: { ...config.apps, [app]: { port: 4000, devCommand: "x" } },
			}),
	};
}

describe("applyIntegrations", () => {
	it("applies each config transform in order and keeps the integrations", () => {
		const order: string[] = [];
		const first: BuncargoIntegration = {
			name: "first",
			config: (config) => {
				order.push("first");
				return config;
			},
		};
		const resolved = applyIntegrations({
			...base,
			integrations: [first, adding("second", "web")],
		});
		expect(order).toEqual(["first"]);
		expect(Object.keys(resolved.apps ?? {})).toEqual(["api", "web"]);
		expect(resolved.integrations?.map((entry) => entry.name)).toEqual([
			"first",
			"second",
		]);
		// Idempotent: a resolved config is not transformed twice.
		expect(applyIntegrations(resolved)).toBe(resolved);
	});

	it("runs the config's hooks first, then each integration's", async () => {
		const calls: string[] = [];
		const resolved = applyIntegrations({
			...base,
			hooks: {
				beforeServers: async () => {
					calls.push("config");
				},
			},
			integrations: [
				{
					name: "one",
					hooks: {
						beforeServers: async () => {
							calls.push("one");
						},
					},
				},
				{
					name: "two",
					hooks: {
						beforeServers: async () => {
							calls.push("two");
						},
					},
				},
			],
		});
		const hook = resolved.hooks?.beforeServers as (
			ctx: unknown,
		) => Promise<void>;
		await hook({});
		expect(calls).toEqual(["config", "one", "two"]);
	});

	it("appends integration checks after the config's", () => {
		const resolved = applyIntegrations({
			...base,
			setupChecks: [{ name: "own", check: () => true }],
			integrations: [
				{ name: "shop", setupChecks: [{ name: "theirs", check: () => true }] },
			],
		});
		expect(resolved.setupChecks?.map((check) => check.name)).toEqual([
			"own",
			"theirs",
		]);
	});

	it("names the integration whose transform throws", () => {
		expect(() =>
			applyIntegrations({
				...base,
				integrations: [
					{
						name: "broken",
						config: () => {
							throw new Error("no toml");
						},
					},
				],
			}),
		).toThrow('Integration "broken" failed to apply: no toml');
	});

	it("leaves a config without integrations alone", () => {
		expect(applyIntegrations(base)).toEqual(base);
	});
});

/** An integration whose factory options decide the app it adds. */
function configurable(options: { app?: string; port?: number }) {
	const integration: BuncargoIntegration = {
		name: "configurable",
		config: (config) =>
			mergeConfigs(config, {
				apps: {
					...config.apps,
					[options.app ?? "tool"]: {
						port: options.port ?? 4000,
						devCommand: "x",
					},
				},
			}),
		withOptions: (overrides) => configurable({ ...options, ...overrides }),
	};
	return integration;
}

describe("applyProfileIntegrations with options by name", () => {
	const withProfiles = (
		profiles: NonNullable<IntegrationConfig["profiles"]>,
	): IntegrationConfig => ({
		...base,
		integrations: [configurable({ app: "tool", port: 4100 }), expo()],
		profiles,
	});

	it("rebuilds the named integration in place with the options merged over its own", () => {
		const config = withProfiles({
			moved: { integrations: { configurable: { port: 4200 } } },
		});

		const applied = applyProfileIntegrations(config, { profile: "moved" });

		expect(applied.apps?.tool).toMatchObject({ port: 4200 });
		expect(applied.integrations?.map((entry) => entry.name)).toEqual([
			"configurable",
			"expo",
		]);
		expect(applyProfileIntegrations(config).apps?.tool).toMatchObject({
			port: 4100,
		});
	});

	it("applies the default profile's options when no profile is named", () => {
		const config = withProfiles({
			default: { integrations: { configurable: { app: "renamed" } } },
		});

		const applied = applyProfileIntegrations(config);

		expect(Object.keys(applied.apps ?? {})).toEqual(["api", "renamed"]);
	});

	it("names the profile and integration it cannot give options to", () => {
		const fixed: BuncargoIntegration = { name: "fixed" };
		const config: IntegrationConfig = {
			...base,
			integrations: [fixed],
			profiles: {
				typo: { integrations: { firebase: { emulators: ["auth"] } } },
				fixed: { integrations: { fixed: {} } },
			},
		};

		expect(() => applyProfileIntegrations(config, { profile: "typo" })).toThrow(
			"profiles.typo.integrations.firebase names no integration in the config's integrations (configured: fixed); add firebase() to integrations, or pass integrations: [firebase({ ... })] in the profile",
		);
		expect(() =>
			applyProfileIntegrations(config, { profile: "fixed" }),
		).toThrow(
			'profiles.fixed.integrations.fixed: integration "fixed" does not take options from a profile; pass a new instance instead: integrations: [fixed({ ... })]',
		);
		// Validation names them for every profile, not only the active one.
		expect(validateConfig(applyIntegrations(config))).toEqual([
			"profiles.typo.integrations.firebase names no integration in the config's integrations (configured: fixed); add firebase() to integrations, or pass integrations: [firebase({ ... })] in the profile",
			'profiles.fixed.integrations.fixed: integration "fixed" does not take options from a profile; pass a new instance instead: integrations: [fixed({ ... })]',
		]);
	});

	it("rejects options that are not an object", () => {
		expect(
			validateConfig(
				applyIntegrations(
					withProfiles({
						// @ts-expect-error - a profile gives an integration an object of options
						bad: { integrations: { configurable: "4200" } },
					}),
				),
			),
		).toEqual([
			"profiles.bad.integrations.configurable must be an object of configurable() options",
		]);
	});
});

describe("validateConfig with integrations", () => {
	it("validates what an integration adds", () => {
		const errors = validateConfig({
			...base,
			integrations: [
				{
					name: "bad",
					config: (config: IntegrationConfig) => ({
						...config,
						apps: { ...config.apps, web: { port: 3000, devCommand: "x" } },
					}),
				},
			],
		});
		expect(errors).toContain(
			"apps.web.port duplicates port 3000 used by apps.api.port",
		);
	});

	it("lets profiles name an app an integration adds", () => {
		expect(
			validateConfig({
				...base,
				integrations: [adding("shop", "shopify")],
				profiles: { default: { apps: ["shopify"] } },
			}),
		).toEqual([]);
	});

	it("rejects malformed integrations", () => {
		expect(
			validateConfig({ ...base, integrations: [{ name: "Bad Name" }] }),
		).toEqual(["integrations.0.name must be a lowercase name"]);
	});
});

describe("expo()", () => {
	it("gives its apps Metro's port and the workspace id, and a registry field", () => {
		const integration = expo({ apps: { mobile: { scheme: "shop" } } });
		integration.config?.({
			...base,
			apps: { mobile: { port: 8081, devCommand: "bunx expo start" } },
		});
		const app = {
			name: "mobile",
			config: resolveApp({ port: 8081, devCommand: "bunx expo start" }),
			port: 8181,
			root: "/nonexistent",
			workspaceId: "ws-1",
		};
		expect(integration.appEnv?.(app)).toEqual({
			EXPO_PUBLIC_BUNCARGO_WORKSPACE_ID: "ws-1",
			RCT_METRO_PORT: "8181",
		});
		expect(integration.describeApp?.(app)).toEqual({ scheme: "shop" });
		expect(integration.appEnv?.({ ...app, name: "api" })).toBeUndefined();
		expect(integration.commands?.sim).toBeDefined();
	});

	it("infers Expo apps from their devCommand by default", () => {
		const integration = expo();
		integration.config?.({
			...base,
			apps: {
				api: { port: 3000, devCommand: "bun dev" },
				mobile: { port: 8081, devCommand: "bunx expo start" },
			},
		});
		const app = (name: string) => ({
			name,
			config: resolveApp({ port: 8081, devCommand: "bunx expo start" }),
			port: 8181,
			root: "/nonexistent",
			workspaceId: "ws-1",
		});
		expect(integration.appEnv?.(app("mobile"))).toBeDefined();
		expect(integration.appEnv?.(app("api"))).toBeUndefined();
	});

	it("rejects an app that is not configured", () => {
		expect(() => expo({ apps: ["nope"] }).config?.(base)).toThrow(
			'"nope" is not a configured app',
		);
	});
});
