import { describe, expect, it } from "bun:test";
import { resolveApps, resolveServices } from "../config/resolve";
import {
	getComposeServiceName,
	planStart,
	resolveSelectedApps,
} from "./start-planning";

describe("resolveSelectedApps", () => {
	it("expands selected apps through transitive requiredApps", () => {
		const apps = resolveApps({
			api: {
				port: 3000,
				devCommand: "bun run api",
			},
			expo: {
				port: 8081,
				devCommand: "bun run expo",
				requiredApps: ["api"],
			},
		});

		const plan = resolveSelectedApps(apps, ["expo"]);

		expect(plan.appNames).toEqual(["api", "expo"]);
		expect(Object.keys(plan.apps)).toEqual(["api", "expo"]);
	});

	it("adds startAfter apps after the requiredApps walk, with what they require", () => {
		const apps = resolveApps({
			db: { port: 3001, devCommand: "bun run db" },
			auth: { port: 3002, devCommand: "bun run auth", requiredApps: ["db"] },
			api: { port: 3000, devCommand: "bun run api", startAfter: ["auth"] },
			web: { port: 5173, devCommand: "bun run web", requiredApps: ["api"] },
		});

		expect(resolveSelectedApps(apps, ["web"]).appNames).toEqual([
			"api",
			"web",
			"db",
			"auth",
		]);
	});

	it("rejects an app name the config lacks", () => {
		expect(() => resolveSelectedApps(resolveApps({}), ["missing"])).toThrow(
			"Unknown app name(s) in onlyApps: missing",
		);
	});
});

describe("planStart", () => {
	it("resolves transitive apps and unique compose services", () => {
		const apps = resolveApps({
			api: {
				port: 3000,
				devCommand: "bun run api",
				requiredServices: ["postgres"],
			},
			expo: {
				port: 8081,
				devCommand: "bun run expo",
				requiredApps: ["api"],
				requiredServices: ["redis", "postgres"],
			},
		});
		const services = resolveServices({
			postgres: {
				port: 5432,
				serviceName: "database",
			},
			redis: {
				port: 6379,
			},
		});

		const plan = planStart(apps, services, { onlyApps: ["expo"] });

		expect(plan.appNames).toEqual(["api", "expo"]);
		expect(plan.requiredServiceKeys).toEqual(["postgres", "redis"]);
	});

	it("allows an app selection without required services", () => {
		const apps = resolveApps({
			expo: {
				port: 8081,
				devCommand: "bun run expo",
			},
		});
		const services = resolveServices({
			postgres: {
				port: 5432,
			},
		});

		expect(
			planStart(apps, services, { onlyApps: ["expo"] }).requiredServiceKeys,
		).toEqual([]);
	});
});

describe("a config with services and no apps", () => {
	it("starts every service", () => {
		const services = resolveServices({
			postgres: { port: 5432 },
			redis: { port: 6379 },
		});
		expect(
			planStart(resolveApps({}), services, {}).requiredServiceKeys,
		).toEqual(["postgres", "redis"]);
	});

	it("still starts nothing for apps that require nothing", () => {
		expect(
			planStart(
				resolveApps({ web: { port: 3000, devCommand: "bun dev" } }),
				resolveServices({ postgres: { port: 5432 } }),
				{},
			).requiredServiceKeys,
		).toEqual([]);
	});
});

describe("getComposeServiceName", () => {
	it("uses serviceName override when present", () => {
		expect(
			getComposeServiceName(
				resolveServices({
					postgres: {
						port: 5432,
						serviceName: "database",
					},
				}),
				"postgres",
			),
		).toBe("database");
	});
});

describe("planStart with onlyServices", () => {
	it("selects the services and their Compose dependencies, and no apps", () => {
		const services = resolveServices({
			postgres: { port: 5432 },
			api: {
				port: 8080,
				docker: { image: "api", depends_on: ["postgres"] },
			},
			redis: { port: 6379 },
		});
		const plan = planStart({}, services, { onlyServices: ["api"] });
		expect(plan.appNames).toEqual([]);
		expect(plan.requiredServiceKeys).toEqual(["api", "postgres"]);
	});

	it("rejects unknown services", () => {
		expect(() => planStart({}, {}, { onlyServices: ["nats"] })).toThrow(
			"Unknown service name(s): nats",
		);
	});
});
