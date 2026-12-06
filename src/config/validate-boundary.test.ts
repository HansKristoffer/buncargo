import { describe, expect, it } from "bun:test";
import { assertValidConfig, validateConfig } from "./validate-config";

const config = () => ({
	projectPrefix: "test",
	services: { postgres: { port: 5432 } },
	apps: { web: { port: 3000, devCommand: "bun run dev" } },
});

describe("unknown config boundary", () => {
	it.each([null, undefined, [], 4, "config"].map((input) => [input]))(
		"rejects outer shape %j",
		(input) => {
			expect(() => assertValidConfig(input)).toThrow("Invalid dev config:");
		},
	);
	it("aggregates nested shape errors with field paths", () => {
		const errors = validateConfig({
			...config(),
			services: { postgres: null },
			apps: { web: { port: 3000, requiredApps: 1 } },
			seed: false,
			migrations: [null],
		});
		expect(errors).toContain("services.postgres must be an object");
		expect(errors).toContain(
			"apps.web.requiredApps must be an array of nonempty strings",
		);
		expect(errors).toContain("seed must be an object");
		expect(errors).toContain("migrations.0 must be an object");
	});
	it.each([NaN, Infinity, -1, 0, 1.5, 65536, "3000"])(
		"rejects invalid app port %j",
		(port) => {
			expect(
				validateConfig({
					...config(),
					apps: { web: { port, devCommand: false } },
				}).join("\n"),
			).toContain("apps.web.port");
		},
	);
	it("rejects secondary port collisions and derived namespace collisions", () => {
		const errors = validateConfig({
			...config(),
			services: { postgres: { port: 5432, secondaryPort: 3000 } },
			apps: { postgresSecondary: { port: 3000, devCommand: false } },
		});
		expect(errors.join("\n")).toContain(
			"conflicts with services.postgres.secondaryPort",
		);
		expect(errors.join("\n")).toContain("duplicates port 3000");
	});
	it("rejects app/service name collisions even with different ports", () => {
		expect(
			validateConfig({
				...config(),
				apps: { postgres: { port: 3000, devCommand: false } },
			}).join("\n"),
		).toContain("computed ports/URLs namespace");
	});
	it.each([NaN, Infinity, -1, 0, "100"])(
		"rejects invalid health duration %j",
		(healthTimeout) => {
			expect(
				validateConfig({
					...config(),
					apps: { web: { port: 3000, devCommand: false, healthTimeout } },
				}).join("\n"),
			).toContain("apps.web.healthTimeout");
		},
	);
	it.each([NaN, -1, 0, "60000"])(
		"rejects invalid stop grace %j",
		(stopGraceMs) => {
			expect(
				validateConfig({
					...config(),
					apps: { web: { port: 3000, devCommand: false, stopGraceMs } },
				}).join("\n"),
			).toContain("apps.web.stopGraceMs");
		},
	);
	it("rejects extra ports that overlap another port or belong to a worker", () => {
		const errors = validateConfig({
			...config(),
			apps: {
				web: { port: 3000, devCommand: "next dev" },
				emulators: { port: 4000, extraPorts: [9099, 5432], devCommand: "x" },
				jobs: { kind: "worker", extraPorts: [9300], devCommand: "x" },
			},
		}).join("\n");
		expect(errors).toContain(
			"apps.emulators.extraPorts[1] duplicates port 5432 used by",
		);
		expect(errors).toContain('Worker "jobs" cannot set extraPorts');
		expect(errors).not.toContain("9099");
	});
	it("reports a worker's missing devCommand once", () => {
		const errors = (devCommand?: false) =>
			validateConfig({
				...config(),
				apps: { jobs: { kind: "worker", devCommand } },
			});
		expect(errors()).toEqual(['App "jobs" must have a devCommand']);
		expect(errors(false)).toEqual(['Worker "jobs" requires a devCommand']);
	});
	it("takes an app host only where named URLs still reach the app", () => {
		const errors = validateConfig({
			...config(),
			apps: {
				admin: { port: 3000, devCommand: "next dev", host: "127.0.0.1" },
				all: { port: 3001, devCommand: "x", host: "::" },
				v6: { port: 3002, devCommand: "x", host: "::1" },
				lan: { port: 3003, devCommand: "x", host: "192.168.1.20" },
				jobs: { kind: "worker", host: "127.0.0.1", devCommand: "x" },
			},
		});
		const reason =
			'must be "127.0.0.1", "0.0.0.0" or "::": named URLs reach an app only on IPv4 loopback or a wildcard bind';
		expect(errors).toEqual([
			`apps.v6.host ${reason}`,
			`apps.lan.host ${reason}`,
			'Worker "jobs" cannot set host',
		]);
	});
	it("validates primary-app references even with no apps", () => {
		expect(
			validateConfig({
				...config(),
				apps: undefined,
				options: { primaryApp: "web", hosts: true },
			}).join("\n"),
		).toContain('options.primaryApp "web"');
	});
	it("preserves raw Compose extensions", () => {
		expect(
			validateConfig({
				...config(),
				services: {
					postgres: {
						port: 5432,
						docker: { image: "postgres", "x-vendor": { arbitrary: true } },
					},
				},
			}),
		).toEqual([]);
	});
});
