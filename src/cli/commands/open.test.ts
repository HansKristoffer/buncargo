import { describe, expect, it } from "bun:test";
import { CliError } from "../errors";
import {
	findTarget,
	openTargets,
	resolveTarget,
	urlJson,
	urlOutput,
} from "./open";

it("names every URL once: apps, then captures, then labels", () => {
	const targets = openTargets(
		{
			apps: { web: {}, shopify: {}, worker: {} },
			services: {},
			urls: { web: "https://web.localhost" },
			loopbackUrls: {},
			publicUrls: { shopify: "https://abc.trycloudflare.com" },
			captured: {
				appUrl: "https://abc.trycloudflare.com",
				previewUrl: "https://s.myshopify.com/admin/oauth",
				secret: "whsec_1",
			},
			details: () => ({
				"Shopify preview": "https://s.myshopify.com/admin/oauth",
				"Shopify admin": "https://admin.shopify.com/store/s/apps/abc",
			}),
		},
		{ connectionUrls: false, urlHostSet: false },
	);
	expect(targets).toEqual({
		web: "https://web.localhost",
		shopify: "https://abc.trycloudflare.com",
		previewUrl: "https://s.myshopify.com/admin/oauth",
		"Shopify admin": "https://admin.shopify.com/store/s/apps/abc",
	});
	expect(findTarget(targets, "shopify admin")).toBe(
		"https://admin.shopify.com/store/s/apps/abc",
	);
	expect(findTarget(targets, "nope")).toBeUndefined();
});

// The TUI's `o` makes the same call: a run with no named hosts serving opens
// loopback, never a named URL that nothing answers.
it("opens loopback when nothing says named hosts are serving", () => {
	const env = {
		apps: { web: {} },
		services: {},
		urls: { web: "https://web.app.localhost" },
		loopbackUrls: { web: "http://localhost:5173" },
		publicUrls: {},
		captured: {},
		details: () => ({}),
	};
	const browser = { connectionUrls: false, urlHostSet: false };
	expect(openTargets(env, browser).web).toBe("http://localhost:5173");
	expect(openTargets({ ...env, hosts: null }, browser).web).toBe(
		"http://localhost:5173",
	);
	expect(openTargets({ ...env, hosts: { active: true } }, browser).web).toBe(
		"https://web.app.localhost",
	);
});

// `url upstash` answered "No URL named" although the run serves it.
describe("services", () => {
	const env = {
		apps: { api: {} },
		services: { upstash: {}, postgres: {}, worker: {} },
		urls: {
			api: "http://localhost:3000",
			upstash: "http://localhost:8079",
			postgres: "postgresql://postgres:postgres@localhost:5432/app",
		},
		loopbackUrls: {
			api: "http://localhost:3000",
			upstash: "http://localhost:8079",
			postgres: "postgresql://postgres:postgres@localhost:5432/app",
		},
		publicUrls: {},
		captured: {},
		details: () => ({}),
	};

	it("lists a service's URL, and its connection URL only for `url`", () => {
		expect(
			openTargets(env, { connectionUrls: true, urlHostSet: false }),
		).toEqual({
			api: "http://localhost:3000",
			upstash: "http://localhost:8079",
			postgres: "postgresql://postgres:postgres@localhost:5432/app",
		});
		expect(
			openTargets(env, { connectionUrls: false, urlHostSet: false }),
		).toEqual({
			api: "http://localhost:3000",
			upstash: "http://localhost:8079",
		});
	});

	it("says why a service has no URL, and what has one", () => {
		const targets = openTargets(env, {
			connectionUrls: true,
			urlHostSet: false,
		});
		expect(resolveTarget(env, targets, "upstash", "url")).toBe(
			"http://localhost:8079",
		);
		const refusal = (name: string, command: "url" | "open") => {
			try {
				resolveTarget(
					env,
					openTargets(env, {
						connectionUrls: command === "url",
						urlHostSet: false,
					}),
					name,
					command,
				);
			} catch (error) {
				if (error instanceof CliError) return [error.message, ...error.hints];
			}
			throw new Error(`${name} resolved`);
		};
		expect(refusal("worker", "url")).toEqual([
			'The service "worker" has no URL: it publishes no port; `buncargo status` lists its container.',
			"Available: api, upstash, postgres",
		]);
		expect(refusal("postgres", "open")[0]).toBe(
			'The service "postgres" has no URL a browser opens; `buncargo url postgres` prints how to connect.',
		);
		expect(refusal("nope", "url")[0]).toBe('No URL named "nope".');
	});
});

// With BUNCARGO_URL_HOST every app URL is plain HTTP on a remote host, where a
// browser gives the page no secure context (crypto.randomUUID, the clipboard).
describe("url with BUNCARGO_URL_HOST", () => {
	const env = {
		apps: { api: {} },
		services: { postgres: {} },
		urls: {
			api: "http://worker.ts.net:3000",
			postgres: "postgresql://postgres:postgres@localhost:5432/app",
		},
		loopbackUrls: { api: "http://localhost:3000" },
		publicUrls: {},
		captured: {},
		details: () => ({}),
	};
	const urlHost = "worker.ts.net";

	it("prints the remote URL for the person, with a warning that names --local", () => {
		const output = urlOutput(env, { name: "api", local: false }, urlHost);
		expect(output.lines).toEqual(["http://worker.ts.net:3000"]);
		expect(output.warning).toContain("`buncargo url api --local`");
	});

	it("prints loopback with --local, and nothing to warn about", () => {
		expect(urlOutput(env, { name: "api", local: true }, urlHost)).toEqual({
			lines: ["http://localhost:3000"],
			warning: undefined,
		});
		expect(urlOutput(env, { name: undefined, local: true }, urlHost)).toEqual({
			lines: [
				"api       http://localhost:3000",
				"postgres  postgresql://postgres:postgres@localhost:5432/app",
			],
			warning: undefined,
		});
	});

	it("says an app bound to loopback is out of the person's reach", () => {
		const bound = {
			...env,
			apps: { api: {}, admin: {} },
			urls: { ...env.urls, admin: "http://127.0.0.1:4000" },
			loopbackUrls: { ...env.loopbackUrls, admin: "http://127.0.0.1:4000" },
		};
		const one = urlOutput(bound, { name: "admin", local: false }, urlHost);
		expect(one.lines).toEqual(["http://127.0.0.1:4000"]);
		expect(one.warning).toStartWith("Only this machine reaches admin:");
		expect(one.warning).toContain("the app's `host`");
		// Found case-insensitively, so warned about under the app's own key.
		expect(
			urlOutput(bound, { name: "Admin", local: false }, urlHost).warning,
		).toStartWith("Only this machine reaches admin:");
		const all = urlOutput(bound, { name: undefined, local: false }, urlHost);
		expect(all.warning).toContain("`buncargo url api --local`");
		expect(all.warning).toContain("Only this machine reaches admin:");
		expect(all.warning).not.toContain("reaches postgres");
		expect(
			urlOutput(bound, { name: "admin", local: true }, urlHost).warning,
		).toBeUndefined();
		expect(
			urlOutput(bound, { name: "admin", local: false }, undefined).warning,
		).toBeUndefined();
	});

	it("does not warn about an https named host", () => {
		const named = {
			...env,
			hosts: { active: true },
			urls: { ...env.urls, api: "https://api.app.localhost" },
		};
		expect(
			urlOutput(named, { name: "api", local: false }, urlHost).warning,
		).toBeUndefined();
	});

	it("honours --local while named hosts or public tunnels are active", () => {
		const live = {
			...env,
			apps: { api: { entryPath: "/app/" }, web: {} },
			hosts: { active: true },
			urls: {
				api: "https://api.worker.ts.net",
				web: "https://web.app.localhost",
			},
			loopbackUrls: { ...env.loopbackUrls, web: "http://localhost:5173" },
			publicUrls: { web: "https://tunnel.example.com" },
		};
		const all = { name: undefined, local: false };
		expect(urlJson(live, all, urlHost).urls).toEqual({
			api: "https://api.worker.ts.net/app/",
			web: "https://tunnel.example.com",
		});
		expect(
			urlOutput(live, { name: "API", local: true }, urlHost).lines,
		).toEqual(["http://localhost:3000/app/"]);
		expect(urlJson(live, { ...all, local: true }, undefined).urls).toEqual({
			api: "http://localhost:3000/app/",
			web: "http://localhost:5173",
		});
	});
});

// `firebase({ inspectFunctions })` describes where a debugger attaches as
// `host:port`, which no browser opens.
it("lists a labelled host:port for `url`, never for `open`", () => {
	const env = {
		apps: { firebase: {} },
		services: {},
		urls: { firebase: "http://localhost:4100" },
		loopbackUrls: {},
		publicUrls: {},
		captured: {},
		details: () => ({
			"Firebase Emulator UI": "http://localhost:4100",
			"Functions inspector": "127.0.0.1:9329",
			"Shopify store": "my-store",
		}),
	};
	expect(urlOutput(env, { name: undefined, local: false }, undefined)).toEqual({
		lines: [
			"firebase             http://localhost:4100",
			"Functions inspector  127.0.0.1:9329",
		],
		warning: undefined,
	});
	expect(
		urlOutput(env, { name: "functions inspector", local: false }, undefined)
			.lines,
	).toEqual(["127.0.0.1:9329"]);
	expect(
		openTargets(env, { connectionUrls: false, urlHostSet: false }),
	).toEqual({ firebase: "http://localhost:4100" });
});

it("builds UrlJson for all targets and for a single target with warnings", () => {
	const env = {
		apps: { api: {} },
		services: { postgres: {} },
		urls: {
			api: "http://worker.ts.net:3000",
			postgres: "postgresql://postgres:postgres@localhost:5432/app",
		},
		loopbackUrls: { api: "http://localhost:3000" },
		publicUrls: {},
		captured: {},
		details: () => ({}),
	};

	const all = urlJson(env, { name: undefined, local: false }, "worker.ts.net");
	expect(all.version).toBe(1);
	expect(all.name).toBeUndefined();
	expect(all.url).toBeUndefined();
	expect(all.urls).toEqual({
		api: "http://worker.ts.net:3000",
		postgres: "postgresql://postgres:postgres@localhost:5432/app",
	});
	expect(all.loopbackUrls).toEqual({
		api: "http://localhost:3000",
		postgres: "postgresql://postgres:postgres@localhost:5432/app",
	});
	expect(all.warnings).toHaveLength(1);
	expect(all.warnings[0]).toContain("Plain HTTP on a remote host");

	const single = urlJson(env, { name: "API", local: true }, "worker.ts.net");
	expect(single).toEqual({
		version: 1,
		name: "api",
		url: "http://localhost:3000",
		loopbackUrl: "http://localhost:3000",
		urls: { api: "http://localhost:3000" },
		loopbackUrls: { api: "http://localhost:3000" },
		warnings: [],
	});

	const remoteSingle = urlJson(
		env,
		{ name: "api", local: false },
		"worker.ts.net",
	);
	expect(remoteSingle.url).toBe("http://worker.ts.net:3000");
	expect(remoteSingle.loopbackUrl).toBe("http://localhost:3000");
});
