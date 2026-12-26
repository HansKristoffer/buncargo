import { describe, expect, it } from "bun:test";
import {
	resolveApps,
	resolveService,
	resolveServices,
} from "../../config/resolve";
import { service } from "../../docker-compose/services";
import type { NamedHost, ServiceConfig } from "../../types";
import {
	applyHostPlanToUrls,
	certificateCovers,
	certificateHostnames,
	isHttpService,
	nonBrowsableHostServiceWarnings,
	planNamedHosts,
	sanitizeDnsLabel,
	sanitizeTld,
} from "./plan";

describe("sanitizeDnsLabel", () => {
	it("lowercases and strips illegal characters", () => {
		expect(sanitizeDnsLabel("Feature_A")).toBe("feature-a");
	});

	it("accepts a name that is also a CLI command", () => {
		expect(sanitizeDnsLabel("status")).toBe("status");
	});

	it("rejects an empty result", () => {
		expect(() => sanitizeDnsLabel("***")).toThrow(/not a valid DNS label/);
	});
});

describe("sanitizeTld", () => {
	it("accepts localhost and multi-label names", () => {
		expect(sanitizeTld("localhost")).toBe("localhost");
		expect(sanitizeTld("dev.example.com")).toBe("dev.example.com");
	});

	it("rejects illegal labels", () => {
		expect(() => sanitizeTld("-bad")).toThrow(/not a valid DNS name/);
	});
});

describe("isHttpService", () => {
	const docs = { port: 9000, docker: { image: "docs" } };
	const urlTemplate = ({ host, port }: { host: string; port: number }) =>
		`http://${host}:${port}/ui`;

	it.each([
		["postgres is TCP", "postgres", { port: 5432 }, false],
		["redis is TCP", "redis", { port: 6379 }, false],
		["mailpit is HTTP", "mailpit", { port: 8025 }, true],
		["typesense is HTTP", "typesense", { port: 8108 }, true],
		[
			"a TCP preset under a custom key",
			"db",
			{ port: 5432, docker: { kind: "preset", preset: "postgres" } },
			false,
		],
		["an HTTP preset under a custom key", "mail", service.mailpit(), true],
		["a custom container that says nothing", "docs", docs, false],
		["one exposing http", "docs", { ...docs, exposeProtocol: "http" }, true],
		[
			"one exposing http with a urlTemplate",
			"docs",
			{ ...docs, exposeProtocol: "http", urlTemplate },
			true,
		],
		[
			"one marked browsable",
			"docs",
			{ ...docs, browsable: true, urlTemplate },
			true,
		],
		[
			"an HTTP preset marked not browsable",
			"mail",
			service.mailpit({ browsable: false }),
			false,
		],
	] satisfies [string, string, ServiceConfig, boolean][])(
		"%s",
		(_reason, name, config, expected) => {
			expect(isHttpService(resolveService(name, config))).toBe(expected);
		},
	);
});

describe("nonBrowsableHostServiceWarnings", () => {
	it("warns when options.hosts.services lists a non-browsable or portless service", () => {
		const services = resolveServices({
			postgres: { port: 5432 },
			mailpit: { port: 8025 },
			worker: { docker: { image: "worker" } },
			docs: {
				port: 9000,
				exposeProtocol: "http",
				urlTemplate: ({ host, port }) => `http://${host}:${port}/ui`,
				docker: { image: "docs" },
			},
		});

		expect(
			nonBrowsableHostServiceWarnings(services, {
				services: ["mailpit", "docs", "postgres", "worker"],
			}),
		).toEqual([
			expect.stringContaining('options.hosts.services includes "postgres"'),
			expect.stringContaining('options.hosts.services includes "worker"'),
		]);
		expect(
			nonBrowsableHostServiceWarnings(services, { services: true }),
		).toEqual([]);
		expect(nonBrowsableHostServiceWarnings(services, true)).toEqual([]);
	});
});

describe("planNamedHosts", () => {
	const services = resolveServices({
		postgres: { port: 5432 },
		mailpit: { port: 8025 },
		typesense: { port: 8108 },
	});
	const apps = resolveApps({
		web: { port: 3001, devCommand: "vite" },
		api: { port: 3000, devCommand: "bun run api" },
	});
	const ports = {
		postgres: 5432,
		mailpit: 8025,
		typesense: 8108,
		web: 3001,
		api: 3000,
	};

	const planFor = (
		overrides: Partial<Parameters<typeof planNamedHosts>[0]> = {},
	) =>
		planNamedHosts({
			projectPrefix: "serpier",
			root: "/repo",
			apps,
			services,
			ports,
			hosts: true,
			...overrides,
		});

	it("names apps and default HTTP services on the main checkout", () => {
		expect(planFor()).toEqual([
			{
				kind: "app",
				name: "web",
				hostname: "web.serpier.localhost",
				baseHostname: "web.serpier.localhost",
				targetPort: 3001,
			},
			{
				kind: "app",
				name: "api",
				hostname: "api.serpier.localhost",
				baseHostname: "api.serpier.localhost",
				targetPort: 3000,
			},
			{
				kind: "service",
				name: "mailpit",
				hostname: "mailpit.serpier.localhost",
				baseHostname: "mailpit.serpier.localhost",
				targetPort: 8025,
			},
			{
				kind: "service",
				name: "typesense",
				hostname: "typesense.serpier.localhost",
				baseHostname: "typesense.serpier.localhost",
				targetPort: 8108,
			},
		]);
	});

	it.each([
		[
			"prefixes the worktree directory name",
			{ worktreeSuffix: "fix-ui" },
			{
				api: "fix-ui.api.serpier.localhost",
				mailpit: "fix-ui.mailpit.serpier.localhost",
			},
		],
		[
			"collapses primaryApp to the bare project hostname",
			{ primaryApp: "web" },
			{ web: "serpier.localhost", api: "api.serpier.localhost" },
		],
		[
			"collapses primaryApp under a worktree",
			{ primaryApp: "web", worktreeSuffix: "fix-ui" },
			{ web: "fix-ui.serpier.localhost" },
		],
		[
			"does not name TCP services even when services is true",
			{ hosts: { services: true } },
			{ postgres: undefined },
		],
		[
			"uses a custom multi-label TLD",
			{ hosts: { tld: "dev.example.com", services: [] } },
			{ api: "api.serpier.dev.example.com" },
		],
	] satisfies [
		string,
		Parameters<typeof planFor>[0],
		Record<string, string | undefined>,
	][])("%s", (_reason, overrides, expected) => {
		const plan = planFor(overrides);
		for (const [name, hostname] of Object.entries(expected)) {
			expect(plan.find((entry) => entry.name === name)?.hostname).toBe(
				hostname,
			);
		}
	});
});

describe("applyHostPlanToUrls", () => {
	it("rewrites matching keys to https hostnames", () => {
		const urls = {
			api: "http://localhost:3000",
			apiLocal: "http://192.168.1.100:3000",
			postgres: "postgresql://postgres:postgres@localhost:5432/postgres",
		};
		applyHostPlanToUrls(urls, [
			{
				kind: "app",
				name: "api",
				hostname: "api.serpier.localhost",
				baseHostname: "api.serpier.localhost",
				targetPort: 3000,
			},
		]);
		expect(urls).toEqual({
			api: "https://api.serpier.localhost",
			apiLocal: "http://192.168.1.100:3000",
			postgres: "postgresql://postgres:postgres@localhost:5432/postgres",
		});
	});
});

describe("certificateHostnames", () => {
	/** A plan entry as `planNamedHosts` builds it: base name plus the checkout's own. */
	const app = (baseHostname: string, worktree?: string): NamedHost => ({
		kind: "app",
		name: "api",
		hostname: worktree ? `${worktree}.${baseHostname}` : baseHostname,
		baseHostname,
		targetPort: 3000,
	});

	// A wildcard matches exactly one label, so covering a worktree of this
	// hostname and a worktree of a sibling are two different names.
	it("covers a future worktree of this hostname and of its siblings", () => {
		expect(
			certificateHostnames([app("api.myapp.localhost")], "localhost"),
		).toEqual([
			"*.api.myapp.localhost",
			"*.myapp.localhost",
			"api.myapp.localhost",
		]);
	});

	it("stops above the TLD, never emitting a wildcard for it", () => {
		const names = certificateHostnames(
			[app("api.myapp.localhost"), app("myapp.localhost")],
			"localhost",
		);
		expect(names).not.toContain("*.localhost");
	});

	it("respects a multi-label TLD", () => {
		const names = certificateHostnames(
			[app("api.myapp.dev.example.com")],
			"dev.example.com",
		);
		expect(names).toContain("*.api.myapp.dev.example.com");
		expect(names).toContain("*.myapp.dev.example.com");
		expect(names).not.toContain("*.dev.example.com");
	});

	// So a worktree's first run mints nothing.
	it("asks for the same names from a worktree as from the main checkout", () => {
		const main = certificateHostnames(
			[app("api.myapp.localhost"), app("myapp.localhost")],
			"localhost",
		);
		const worktree = certificateHostnames(
			[app("api.myapp.localhost", "fix-ui"), app("myapp.localhost", "fix-ui")],
			"localhost",
		);
		expect(worktree).toEqual(main);
	});

	it("covers the worktree's actual hostnames with those names", () => {
		const main = certificateHostnames(
			[app("api.myapp.localhost"), app("myapp.localhost")],
			"localhost",
		);
		for (const hostname of [
			"fix-ui.api.myapp.localhost",
			"fix-ui.myapp.localhost",
		]) {
			expect(certificateCovers(new Set(main), hostname)).toBe(true);
		}
	});

	it("deduplicates across a plan", () => {
		const names = certificateHostnames(
			[app("api.myapp.localhost"), app("web.myapp.localhost")],
			"localhost",
		);
		expect(names.filter((name) => name === "*.myapp.localhost")).toHaveLength(
			1,
		);
	});
});

describe("certificateCovers", () => {
	it.each([
		["an exact name", "api.myapp.localhost", "api.myapp.localhost", true],
		[
			"one label under a wildcard",
			"*.myapp.localhost",
			"api.myapp.localhost",
			true,
		],
		// The rule browsers apply: a wildcard is one label, not a suffix match.
		[
			"two labels under a wildcard",
			"*.myapp.localhost",
			"fix-ui.api.myapp.localhost",
			false,
		],
		["a different domain", "*.myapp.localhost", "api.other.localhost", false],
		[
			"a single label under a wildcard",
			"*.myapp.localhost",
			"localhost",
			false,
		],
		["an exact single label", "localhost", "localhost", true],
	])("%s", (_reason, name, hostname, covered) => {
		expect(certificateCovers(new Set([name]), hostname)).toBe(covered);
	});
});
