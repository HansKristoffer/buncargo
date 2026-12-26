import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig, SecretsScopeConfig } from "../../types";
import { until, useEnv, useTempHome } from "../test-env.testing";
import { sessionOrganization } from "./auth";
import { InfisicalLoginError } from "./errors";
import { type FakeInfisical, useFakeInfisical } from "./fake-infisical.testing";
import { clearScopeSecretsCache } from "./fetch";
import {
	applyInfisicalProjectConfig,
	describeSecretsError,
	ensureSecretsSession,
	fetchScopeSecrets,
	type InfisicalScope,
	loadAppSecrets,
	readInfisicalProjectId,
	requiredSecretKeys,
	resolveScopes,
} from "./index";
import {
	applySecretDefaults,
	mergeSecretsConfig,
	missingRequiredSecrets,
	secretMatcher,
} from "./scope";

const home = useTempHome();
// A shell's own credentials, and exports of the keys these tests inject.
useEnv({
	CI: undefined,
	SECRETS_ENV: undefined,
	INFISICAL_TOKEN: undefined,
	INFISICAL_UNIVERSAL_AUTH_ACCESS_TOKEN: undefined,
	INFISICAL_UNIVERSAL_AUTH_FILE: undefined,
	INFISICAL_CLIENT_ID: undefined,
	INFISICAL_CLIENT_SECRET: undefined,
	OPENAI_API_KEY: undefined,
	DATABASE_URL: undefined,
	API_KEY: undefined,
});
const useFake = useFakeInfisical();
let fake: FakeInfisical;

function start(options: Parameters<typeof useFake>[0] = {}) {
	fake = useFake(options);
	fake.projects.p1 = { secrets: { OPENAI_API_KEY: "sk-project", BLANK: "" } };
	return fake;
}

function exportIdentity(clientSecret: "right" | "wrong") {
	process.env.INFISICAL_CLIENT_ID = "id";
	process.env.INFISICAL_CLIENT_SECRET = clientSecret;
}

function writeIdentityFile(siteUrl: string) {
	mkdirSync(join(home(), ".infisical"), { recursive: true });
	writeFileSync(
		join(home(), ".infisical", "universal-auth.json"),
		JSON.stringify({ clientId: "id", clientSecret: "right", siteUrl }),
	);
}

/** A resolved scope on the running fake, as the environment layer passes one. */
function scopeOf(
	projectId: string,
	extra: SecretsScopeConfig = {},
): InfisicalScope {
	const scope = resolveScopes(
		{ projectId, siteUrl: fake.siteUrl, ...extra },
		undefined,
		{},
	)[0];
	if (!scope) throw new Error("Missing test scope");
	return scope;
}

function app(projectId: string, extra: Partial<AppConfig> = {}): AppConfig {
	return {
		port: 3000,
		devCommand: "true",
		...extra,
		secrets: { projectId, siteUrl: fake.siteUrl, ...extra.secrets },
	} as AppConfig;
}

/** What `work` returns, and every warning it printed. */
async function warningsOf(work: () => Promise<unknown>) {
	const warnings: string[] = [];
	const warn = console.warn;
	console.warn = (message: unknown) => warnings.push(String(message));
	try {
		return { result: await work(), warnings };
	} finally {
		console.warn = warn;
	}
}

describe("shared request cancellation", () => {
	it.each([0, 1])(
		"cancels waiter %s without cancelling the other scope consumer",
		async (index) => {
			const infisical = start({ holdRequests: true });
			const controllers = [new AbortController(), new AbortController()];
			const pending = controllers.map((controller) =>
				fetchScopeSecrets(scopeOf("p1"), {
					signal: controller.signal,
				}),
			);
			const cancelled = pending[index].then(
				() => "fulfilled",
				(error) => error,
			);
			const survivor = pending[1 - index];
			void survivor.catch(() => {});
			await until(() => infisical.requests.includes("GET /api/v4/secrets"), {
				what: "the held list request",
			});
			controllers[index].abort(new Error("Cancelled waiter"));
			expect(await cancelled).toMatchObject({ message: "Cancelled waiter" });
			infisical.release();
			expect(await survivor).toEqual({ OPENAI_API_KEY: "sk-project" });
			expect(
				infisical.requests.filter((path) => path === "GET /api/v4/secrets"),
			).toHaveLength(1);
			expect(infisical.cliCalls()).toHaveLength(1);
		},
	);

	it("keeps shared CLI authentication alive for a different scope", async () => {
		const infisical = start({ holdCli: true });
		infisical.projects.p2 = { secrets: { KEY: "second" } };
		const controller = new AbortController();
		const first = fetchScopeSecrets(scopeOf("p1"), {
			signal: controller.signal,
		});
		const cancelled = first.then(
			() => "fulfilled",
			(error) => error,
		);
		const second = fetchScopeSecrets(scopeOf("p2"));
		void second.catch(() => {});
		await until(() => infisical.cliCalls().length > 0, {
			what: "the held CLI run",
		});
		controller.abort(new Error("Cancelled scope"));
		expect(await cancelled).toMatchObject({ message: "Cancelled scope" });
		infisical.release();
		expect(await second).toEqual({ KEY: "second" });
		expect(infisical.cliCalls()).toHaveLength(1);
	});
});

describe("resolveScopes for one scope", () => {
	it("defaults to hanzio's EU cloud and keeps the organization", () => {
		expect(
			resolveScopes(
				{ projectId: "p1" },
				{ organizationId: "org-a", environment: "staging" },
				{},
			)[0],
		).toEqual({
			projectId: "p1",
			organizationId: "org-a",
			environment: "staging",
			siteUrl: "https://eu.infisical.com",
			path: "/",
		});
		expect(
			resolveScopes({ projectId: "p1" }, undefined, { SECRETS_ENV: "qa" })[0]
				?.environment,
		).toBe("qa");
		expect(resolveScopes(undefined, undefined, {})[0]).toBeUndefined();
	});
});

describe("applySecretDefaults", () => {
	it("resolves each opted-in app's scope, keeping its required keys", () => {
		const apps = {
			api: {
				port: 3000,
				devCommand: "true",
				secrets: { required: ["DB"] },
			} as AppConfig,
			plain: { port: 3001, devCommand: "true" } as AppConfig,
		};
		const resolved = applySecretDefaults(apps, { projectId: "p1" }, {});
		expect(resolved.api.secrets).toEqual({
			projectId: "p1",
			environment: "dev",
			siteUrl: "https://eu.infisical.com",
			path: "/",
			required: ["DB"],
		});
		expect(resolved.plain).toBe(apps.plain);
	});
});

describe("session tokens", () => {
	it("reads the organization claim", () => {
		expect(sessionOrganization("a.eyJvcmdhbml6YXRpb25JZCI6Im8xIn0.c")).toBe(
			"o1",
		);
		expect(sessionOrganization("garbage")).toBeUndefined();
	});
});

describe("loadAppSecrets", () => {
	it("fetches a shared scope once, over HTTP, with one CLI call", async () => {
		const infisical = start();
		const secrets = await loadAppSecrets({
			web: app("p1"),
			marketing: app("p1"),
		});
		expect(secrets).toEqual({
			web: { OPENAI_API_KEY: "sk-project" },
			marketing: { OPENAI_API_KEY: "sk-project" },
		});
		expect(infisical.cliCalls()).toHaveLength(1);
		expect(infisical.cliCalls()[0]).toContain("user get token");
		expect(infisical.requests).toEqual(["GET /api/v4/secrets"]);
	});

	// Projects in two organizations, side by side, without `infisical switch`.
	it("scopes the session to the scope's organization", async () => {
		const infisical = start({ cliOrganization: "org-a" });
		infisical.projects.p2 = { secrets: { B: "2" } };
		const secrets = await loadAppSecrets({
			a: app("p1", { secrets: { organizationId: "org-a" } }),
			b: app("p2", { secrets: { organizationId: "org-b" } }),
		});
		expect(infisical.cliCalls()).toHaveLength(1);
		expect(secrets).toEqual({
			a: { OPENAI_API_KEY: "sk-project" },
			b: { B: "2" },
		});
		expect(
			infisical.requests.filter((entry) =>
				entry.includes("select-organization"),
			),
		).toHaveLength(1);
	});

	it("finds the organization that owns the project when the login spans several", async () => {
		const infisical = start({
			cliOrganization: "org-a",
			organizations: ["org-a", "org-b", "org-c"],
			projectOrganizations: { p2: "org-c" },
		});
		infisical.projects.p2 = { secrets: { B: "2" } };

		expect(await fetchScopeSecrets(scopeOf("p2"))).toEqual({ B: "2" });
		expect(infisical.requests).toEqual([
			"GET /api/v4/secrets",
			"GET /api/v1/organization",
			"POST /api/v3/auth/select-organization",
			"GET /api/v4/secrets",
			"POST /api/v3/auth/select-organization",
			"GET /api/v4/secrets",
		]);

		// The project's next scope goes to org-c straight away, reusing its exchanged token.
		infisical.requests.length = 0;
		expect(await fetchScopeSecrets(scopeOf("p2", { path: "/other" }))).toEqual({
			B: "2",
		});
		expect(infisical.requests).toEqual(["GET /api/v4/secrets"]);
	});

	it("names the fix when no organization of the login can read the project", async () => {
		const infisical = start({
			cliOrganization: "org-a",
			organizations: ["org-a", "org-mfa", "org-sso", "org-b"],
			mfaOrganizations: ["org-mfa"],
			exchangeRefusedOrganizations: ["org-sso"],
			projectOrganizations: { p1: "org-elsewhere" },
		});

		const { warnings } = await warningsOf(() =>
			loadAppSecrets({ api: app("p1") }),
		);
		// The session's own refusal, then where else it looked.
		expect(warnings[0]).toContain(
			"Infisical refused a session in organization org-a access to project p1 (HTTP 403). The login's other organizations (Org org-mfa, Org org-sso, Org org-b) could not read it either.",
		);
		expect(warnings[0]).toContain(
			`Fix: infisical login --domain=${fake.siteUrl} and pick Org org-mfa or Org org-sso, which would not take this session (MFA, SSO or a policy), or set secrets.organizationId to the organization that owns project p1.`,
		);
		// A refused exchange is skipped, not the end of the search.
		expect(
			infisical.requests.filter((entry) => entry === "GET /api/v4/secrets"),
		).toHaveLength(2);
	});

	it("keeps an organization the scope names, without trying the others", async () => {
		const infisical = start({
			cliOrganization: "org-a",
			organizations: ["org-a", "org-b"],
			projectOrganizations: { p1: "org-b" },
		});

		const { warnings } = await warningsOf(() =>
			loadAppSecrets({
				api: app("p1", { secrets: { organizationId: "org-a" } }),
			}),
		);
		expect(warnings[0]).toContain("(HTTP 403)");
		expect(infisical.requests).not.toContain("GET /api/v1/organization");
	});

	it("lets the folder's own value beat an imported one", async () => {
		const infisical = start();
		infisical.projects.p1 = {
			secrets: { A: "own" },
			imports: { A: "imported", B: "imported" },
		};
		expect(await loadAppSecrets({ api: app("p1") })).toEqual({
			api: { A: "own", B: "imported" },
		});
	});

	it("keeps the developer's own exported value", async () => {
		start();
		process.env.OPENAI_API_KEY = "sk-local";
		expect(await loadAppSecrets({ api: app("p1") })).toEqual({ api: {} });
	});

	it("injects machine-auth secrets once per scope across apps and commands", async () => {
		const infisical = start();
		exportIdentity("right");
		expect(await loadAppSecrets({ api: app("p1"), web: app("p1") })).toEqual({
			api: { OPENAI_API_KEY: "sk-project" },
			web: { OPENAI_API_KEY: "sk-project" },
		});
		await fetchScopeSecrets(scopeOf("p1"));
		expect(infisical.cliCalls()).toEqual([]);
		expect(infisical.requests).toEqual([
			"POST /api/v1/auth/universal-auth/login",
			"GET /api/v4/secrets",
		]);
	});

	it("stops on a missing session with the login, in CI too, never the CLI's output", async () => {
		start({ cliFails: true });
		process.env.CI = "true";
		const failure = await loadAppSecrets({ api: app("p1") }).catch(
			(error: unknown) => error,
		);

		expect(failure).toBeInstanceOf(InfisicalLoginError);
		expect(describeSecretsError(failure)).toContain(
			`infisical login --domain=${fake.siteUrl}`,
		);
		expect(describeSecretsError(failure)).not.toContain("secret-looking");
	});

	it("only warns about a missing session with an exported token", async () => {
		start({ cliFails: true });
		process.env.INFISICAL_TOKEN = "st.exported";
		const { result, warnings } = await warningsOf(() =>
			loadAppSecrets({ api: app("p1") }),
		);
		expect(result).toEqual({ api: {} });
		expect(warnings[0]).toContain("infisical login --domain=");
		expect(warnings[0]).not.toContain("secret-looking");
	});

	it("warns and goes on when a signed-in scope cannot be read", async () => {
		start();
		const { result, warnings } = await warningsOf(() =>
			loadAppSecrets({ api: app("missing") }),
		);
		expect(result).toEqual({ api: {} });
		expect(warnings[0]).toContain("HTTP 404");
	});

	it("reports MFA instead of guessing", async () => {
		start({ mfaOrganizations: ["org-mfa"] });
		await expect(
			fetchScopeSecrets(scopeOf("p1", { organizationId: "org-mfa" })),
		).rejects.toThrow("requires MFA");
	});
});

describe("fetchScopeSecrets with a machine identity", () => {
	it("reads the machine identity file in the home, for its own instance only", async () => {
		const infisical = start();
		writeIdentityFile(infisical.siteUrl);
		expect(await fetchScopeSecrets(scopeOf("p1"))).toEqual({
			OPENAI_API_KEY: "sk-project",
		});
		expect(infisical.cliCalls()).toEqual([]);

		// Another instance's identity is never sent here: the CLI session is used.
		clearScopeSecretsCache();
		writeIdentityFile("https://other.example.com");
		await fetchScopeSecrets(scopeOf("p1")).catch(() => {});
		expect(infisical.cliCalls().length).toBeGreaterThan(0);
	});

	it("names the scope when Infisical has no such project", async () => {
		start();
		const error = await fetchScopeSecrets(scopeOf("nope")).catch(
			(caught: unknown) => caught,
		);
		expect(describeSecretsError(error)).toBe(
			`Infisical list secrets failed (HTTP 404). Fix: check that project nope has environment "dev" and path "/" on ${fake.siteUrl}; a 404 usually means one of them is misspelled or missing.`,
		);
	});
});

describe("a machine identity across scopes", () => {
	it("signs in once per site and lists each scope: N scopes, N+1 calls", async () => {
		const infisical = start();
		infisical.projects.p2 = { secrets: { B: "2" } };
		infisical.projects.p3 = { secrets: { C: "3" } };
		writeIdentityFile(infisical.siteUrl);

		expect(
			await loadAppSecrets({ a: app("p1"), b: app("p2"), c: app("p3") }),
		).toEqual({
			a: { OPENAI_API_KEY: "sk-project" },
			b: { B: "2" },
			c: { C: "3" },
		});
		expect(infisical.cliCalls()).toEqual([]);
		expect(infisical.requests.sort()).toEqual([
			"GET /api/v4/secrets",
			"GET /api/v4/secrets",
			"GET /api/v4/secrets",
			"POST /api/v1/auth/universal-auth/login",
		]);
	});
});

describe("what a scope injects", () => {
	async function outputOf(work: () => Promise<unknown>) {
		const lines: string[] = [];
		const { log, warn } = console;
		console.log = (message: unknown) => lines.push(`log ${message}`);
		console.warn = (message: unknown) => lines.push(`warn ${message}`);
		try {
			return { result: await work(), lines };
		} finally {
			Object.assign(console, { log, warn });
		}
	}

	it("keeps only the listed keys, drops excluded ones, and names what each scope injects", async () => {
		const infisical = start();
		infisical.projects.p1 = {
			secrets: {
				DATABASE_URL: "postgres://x",
				RESEND_KEY: "re_1",
				SENTRY: "s",
			},
		};
		const apps = {
			api: app("p1", { secrets: { exclude: ["RESEND_KEY"] } }),
			worker: app("p1", { secrets: { only: ["SENTRY", "MISSING"] } }),
		};

		const first = await outputOf(() => loadAppSecrets(apps));
		const again = await outputOf(() => loadAppSecrets(apps));

		expect(first.result).toEqual({
			api: { DATABASE_URL: "postgres://x", SENTRY: "s" },
			worker: { SENTRY: "s" },
		});
		expect(first.lines.sort()).toEqual([
			expect.stringMatching(
				/^log .*Infisical p1 dev for api: DATABASE_URL, SENTRY$/,
			),
			expect.stringMatching(/^log .*Infisical p1 dev for worker: SENTRY$/),
		]);
		expect(first.lines.join("\n")).not.toContain("postgres://x");
		expect(infisical.requests).toEqual(["GET /api/v4/secrets"]);
		// One line per scope per run, though a start loads its secrets twice.
		expect(again.lines).toEqual([]);
	});

	it("warns when the shell's SECRETS_ENV hands dev another environment", async () => {
		start();
		process.env.SECRETS_ENV = "prod";
		const apps = applySecretDefaults(
			{ api: app("p1") },
			undefined,
			process.env,
		);

		const { lines } = await outputOf(() => loadAppSecrets(apps));

		expect(lines).toEqual([
			expect.stringMatching(
				/^warn .*SECRETS_ENV=prod in this shell: api get Infisical p1 prod: OPENAI_API_KEY\. Unset SECRETS_ENV/,
			),
		]);
	});
});

describe("missingRequiredSecrets", () => {
	it("names what each app would start without", () => {
		expect(
			missingRequiredSecrets(
				{
					api: app("p1", { secrets: { required: ["DB", "KEY"] } }),
					web: app("p1", { secrets: { required: ["KEY"] } }),
				},
				(name) => (name === "api" ? { KEY: "x" } : { KEY: "y" }),
			),
		).toEqual({ api: ["DB"] });
	});

	it("aggregates required keys across layered scopes", () => {
		expect(
			missingRequiredSecrets(
				{
					backend: {
						secrets: [
							{
								projectId: "p1",
								path: "/backend",
								required: ["DB_KEY", "SHARED"],
							},
							{
								projectId: "p1",
								environment: "prod",
								path: "/functions",
								only: ["UNLEASH_A"],
								required: ["UNLEASH_A", "SHARED"],
							},
						],
					},
				},
				() => ({ DB_KEY: "ok" }),
			),
		).toEqual({ backend: ["SHARED", "UNLEASH_A"] });
	});
});

describe("layered scopes", () => {
	const EU = "https://eu.infisical.com";
	/** A resolved layer, on hanzio's EU cloud unless `extra` names a site. */
	const layer = (
		projectId: string,
		environment: string,
		path: string,
		extra: Partial<InfisicalScope> & { required?: string[] } = {},
	): InfisicalScope => ({
		projectId,
		environment,
		siteUrl: EU,
		path,
		...extra,
	});

	const layeredConfig = [
		{ projectId: "p1", environment: "local", path: "/shared" },
		{ path: "/extra" },
		{ environment: "prod", path: "/flags", only: ["FLAG_A"] },
	];
	// Filters stay on the layer that names them: toEqual, so a leaked one fails.
	it.each<
		[
			string,
			Parameters<typeof resolveScopes>[0],
			Parameters<typeof resolveScopes>[1],
			InfisicalScope[],
		]
	>([
		[
			"layers take the connection from the defaults and keep their own filters",
			[
				{ path: "/backend", exclude: ["NOISY"] },
				{
					environment: "prod",
					path: "/functions",
					only: ["UNLEASH_1", "UNLEASH_2"],
				},
			],
			{
				projectId: "proj-eu",
				organizationId: "org-1",
				environment: "dev",
				siteUrl: EU,
			},
			[
				layer("proj-eu", "dev", "/backend", {
					organizationId: "org-1",
					exclude: ["NOISY"],
				}),
				layer("proj-eu", "prod", "/functions", {
					organizationId: "org-1",
					only: ["UNLEASH_1", "UNLEASH_2"],
				}),
			],
		],
		[
			"later layers take the connection of the first",
			[
				{
					projectId: "p-own",
					siteUrl: "https://app.infisical.com",
					path: "/a",
				},
				{ environment: "prod", path: "/b", only: ["K"] },
			],
			undefined,
			[
				layer("p-own", "dev", "/a", { siteUrl: "https://app.infisical.com" }),
				layer("p-own", "prod", "/b", {
					siteUrl: "https://app.infisical.com",
					only: ["K"],
				}),
			],
		],
		[
			"config-level filters never reach an app's layers",
			[
				{ path: "/backend" },
				{ environment: "prod", path: "/functions", only: ["UNLEASH_A"] },
			],
			{ projectId: "p1", environment: "local", exclude: ["UNLEASH_A"] },
			[
				layer("p1", "local", "/backend"),
				layer("p1", "prod", "/functions", { only: ["UNLEASH_A"] }),
			],
		],
		[
			"a layer without an environment takes the one before it",
			undefined,
			layeredConfig,
			[
				layer("p1", "local", "/shared"),
				layer("p1", "local", "/extra"),
				layer("p1", "prod", "/flags", { only: ["FLAG_A"] }),
			],
		],
		[
			"a profile's environment reaches every layer but a pinned one",
			undefined,
			mergeSecretsConfig(layeredConfig, { environment: "staging" }),
			[
				layer("p1", "staging", "/shared"),
				layer("p1", "staging", "/extra"),
				layer("p1", "prod", "/flags", { only: ["FLAG_A"] }),
			],
		],
		[
			"a layered profile keeps the base's environment",
			undefined,
			mergeSecretsConfig({ projectId: "p1", environment: "local" }, [
				{ path: "/a" },
				{ path: "/b" },
			]),
			[layer("p1", "local", "/a"), layer("p1", "local", "/b")],
		],
	])("resolveScopes: %s", (_, scopes, defaults, expected) => {
		expect(resolveScopes(scopes, defaults, {})).toEqual(expected);
	});

	it("preserves layered scopes and required keys in applySecretDefaults and mergeSecretsConfig", () => {
		const layeredDefaults = [
			{ projectId: "p1", environment: "dev", path: "/shared" },
			{ environment: "prod", path: "/flags", only: ["UNLEASH_A"] },
		] as const;

		const resolved = applySecretDefaults(
			{
				optIn: {
					port: 3000,
					devCommand: "true",
					secrets: { required: ["REQ"] },
				} as AppConfig,
				layered: {
					port: 3001,
					devCommand: "true",
					secrets: [
						{ path: "/backend", required: ["DB"] },
						{
							environment: "prod",
							path: "/functions",
							only: ["UNLEASH_B"],
							required: ["UNLEASH_B"],
						},
					],
				} as AppConfig,
			},
			layeredDefaults,
			{},
		);
		expect(Array.isArray(resolved.optIn.secrets)).toBe(true);
		expect(requiredSecretKeys(resolved.optIn.secrets)).toEqual(["REQ"]);
		expect(requiredSecretKeys(resolved.layered.secrets)).toEqual([
			"DB",
			"UNLEASH_B",
		]);
		expect(resolved.layered.secrets).toEqual([
			layer("p1", "dev", "/backend", { required: ["DB"] }),
			layer("p1", "prod", "/functions", {
				only: ["UNLEASH_B"],
				required: ["UNLEASH_B"],
			}),
			layer("p1", "prod", "/flags", { only: ["UNLEASH_A"] }),
		]);
		// Re-resolving already-baked scopes against the same defaults is idempotent.
		expect(
			resolveScopes(resolved.layered.secrets, layeredDefaults, {}),
		).toHaveLength(3);

		expect(mergeSecretsConfig(layeredDefaults, false)).toBe(false);
	});

	it("merges layered scopes in declared order and shares folderKey fetches", async () => {
		const infisical = start();
		infisical.folders["p1:dev:/backend"] = {
			secrets: {
				API_KEY: "dev-api",
				UNLEASH_URL: "dev-unleash",
				EXTRA: "keep-me",
			},
		};
		infisical.folders["p1:prod:/functions"] = {
			secrets: {
				UNLEASH_URL: "prod-unleash",
				UNLEASH_TOKEN: "prod-token",
				PROD_SECRET_NOT_ALLOWED: "must-not-leak",
			},
		};

		const apps = applySecretDefaults(
			{
				backend: {
					port: 3000,
					devCommand: "true",
					secrets: [
						{ path: "/backend", exclude: ["EXTRA"] },
						{
							environment: "prod",
							path: "/functions",
							only: ["UNLEASH_URL", "UNLEASH_TOKEN"],
						},
					],
				} as AppConfig,
				worker: {
					port: 3001,
					devCommand: "true",
					// Same prod folder as backend's layer 2, different `only` filter -> shares folderKey fetch!
					secrets: [
						{ path: "/backend" },
						{
							environment: "prod",
							path: "/functions",
							only: ["UNLEASH_TOKEN"],
						},
					],
				} as AppConfig,
			},
			{ projectId: "p1", siteUrl: infisical.siteUrl, environment: "dev" },
			{},
		);

		const secrets = await loadAppSecrets(apps);
		expect(secrets).toEqual({
			backend: {
				API_KEY: "dev-api",
				UNLEASH_URL: "prod-unleash",
				UNLEASH_TOKEN: "prod-token",
			},
			worker: {
				API_KEY: "dev-api",
				EXTRA: "keep-me",
				UNLEASH_URL: "dev-unleash",
				UNLEASH_TOKEN: "prod-token",
			},
		});
		// Only 2 distinct folders (dev:/backend and prod:/functions), despite 4 filtered scopes!
		expect(
			infisical.requests.filter((entry) => entry === "GET /api/v4/secrets"),
		).toHaveLength(2);
	});

	it("preserves trailing config/profile overlay layers on apps with their own path", async () => {
		const infisical = start();
		infisical.folders["p1:dev:/frontend"] = {
			secrets: {
				FRONTEND_KEY: "dev-fe",
				FB_PRIVATE_KEY_A: "strip-me",
				UNLEASH_URL: "dev-unleash",
				NEXT_PUBLIC_UNLEASH_TOKEN: "dev-token",
			},
		};
		infisical.folders["p1:prod:/functions"] = {
			secrets: {
				UNLEASH_URL: "prod-unleash",
				NEXT_PUBLIC_UNLEASH_TOKEN: "prod-token",
				PROD_ONLY_SECRET: "must-not-leak",
			},
		};

		const defaults = [
			{
				projectId: "p1",
				siteUrl: infisical.siteUrl,
				environment: "dev",
				exclude: ["FB_PRIVATE_KEY_*"],
			},
			{
				environment: "prod",
				path: "/functions",
				only: ["UNLEASH_*", "NEXT_PUBLIC_UNLEASH_*"],
			},
		];

		const apps = applySecretDefaults(
			{
				frontend: {
					port: 3000,
					devCommand: "true",
					secrets: { path: "/frontend", required: ["FRONTEND_KEY"] },
				} as AppConfig,
			},
			defaults,
			{},
		);

		expect(apps.frontend.secrets).toEqual([
			{
				projectId: "p1",
				siteUrl: infisical.siteUrl,
				environment: "dev",
				path: "/frontend",
				exclude: ["FB_PRIVATE_KEY_*"],
				required: ["FRONTEND_KEY"],
			},
			{
				projectId: "p1",
				siteUrl: infisical.siteUrl,
				environment: "prod",
				path: "/functions",
				only: ["UNLEASH_*", "NEXT_PUBLIC_UNLEASH_*"],
			},
		]);

		const loaded = await loadAppSecrets(apps);
		expect(loaded).toEqual({
			frontend: {
				FRONTEND_KEY: "dev-fe",
				UNLEASH_URL: "prod-unleash",
				NEXT_PUBLIC_UNLEASH_TOKEN: "prod-token",
			},
		});
	});

	it("matches wildcard globs in only and exclude patterns", () => {
		const matches = secretMatcher(["FB_PRIVATE_KEY_*", "FLAG_?", "EXACT"]);
		const keys = ["FB_PRIVATE_KEY_1", "FB_PRIVATE_KEY_", "FLAG_A", "EXACT"];
		expect(keys.filter(matches)).toEqual(keys);
		expect(["OTHER_KEY", "FLAG_AB", "EXACT_2"].filter(matches)).toEqual([]);
	});

	it("reads projectId from .infisical.json without opting in unconfigured scopes", () => {
		const dir = join(home(), "infisical-repo");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, ".infisical.json"),
			JSON.stringify({ workspaceId: "ws-from-file" }),
		);

		expect(readInfisicalProjectId(dir)).toBe("ws-from-file");
		const readDir = () => readInfisicalProjectId(dir);

		const plain = applyInfisicalProjectConfig({ apps: { api: {} } }, readDir);
		expect(plain).toEqual({ apps: { api: {} } });

		const configured = applyInfisicalProjectConfig(
			{
				secrets: { environment: "dev" } as SecretsScopeConfig,
				apps: {
					api: { secrets: { path: "/api" } as SecretsScopeConfig },
				},
			},
			readDir,
		);
		expect(configured.secrets).toEqual({
			projectId: "ws-from-file",
			environment: "dev",
		});

		const appOnly = applyInfisicalProjectConfig(
			{
				secrets: undefined as SecretsScopeConfig | undefined,
				apps: {
					api: { secrets: { path: "/api" } as SecretsScopeConfig },
					web: {
						secrets: {
							projectId: "explicit-id",
							path: "/web",
						} as SecretsScopeConfig,
					},
				},
			},
			readDir,
		);
		expect(appOnly.secrets).toBeUndefined();
		expect(appOnly.apps?.api.secrets).toEqual({
			projectId: "ws-from-file",
			path: "/api",
		});
		expect(appOnly.apps?.web.secrets).toEqual({
			projectId: "explicit-id",
			path: "/web",
		});

		const disabled = applyInfisicalProjectConfig(
			{
				secrets: false as const,
				apps: { api: { secrets: { path: "/api" } } },
				profiles: {
					cloud: { secrets: { environment: "staging" } as SecretsScopeConfig },
				},
			},
			readDir,
		);
		expect(disabled.secrets).toBe(false);
		expect(disabled.apps?.api.secrets).toEqual({ path: "/api" });
		expect(disabled.profiles?.cloud.secrets).toEqual({
			projectId: "ws-from-file",
			environment: "staging",
		});
	});
});

it("retries a rejected session token after login and clears settled tokens", async () => {
	const infisical = start({ cliFails: true });
	const scope = scopeOf("p1");
	await expect(fetchScopeSecrets(scope)).rejects.toThrow(
		"No Infisical session",
	);
	infisical.signIn();
	expect(await fetchScopeSecrets(scope)).toEqual({
		OPENAI_API_KEY: "sk-project",
	});
	expect(infisical.cliCalls()).toHaveLength(2);
	clearScopeSecretsCache();
	await fetchScopeSecrets(scope);
	expect(infisical.cliCalls()).toHaveLength(3);
});

describe("a session token Infisical stopped accepting", () => {
	it("is asked for again once, for the next scope of a long run", async () => {
		const infisical = start();
		infisical.projects.p2 = { secrets: { B: "2" } };
		await fetchScopeSecrets(scopeOf("p1"));
		infisical.rotateSession();

		expect(await fetchScopeSecrets(scopeOf("p2"))).toEqual({ B: "2" });
		expect(infisical.cliCalls()).toHaveLength(2);
	});

	it("is asked for again when the organization exchange refuses it", async () => {
		const infisical = start({ cliOrganization: "org-a" });
		infisical.projects.p2 = { secrets: { B: "2" } };
		await fetchScopeSecrets(scopeOf("p1"));
		infisical.rotateSession();

		expect(
			await fetchScopeSecrets(scopeOf("p2", { organizationId: "org-b" })),
		).toEqual({ B: "2" });
		expect(infisical.cliCalls()).toHaveLength(2);
	});

	it("is exchanged again whenever only an organization's token expired", async () => {
		const infisical = start({ cliOrganization: "org-a" });
		const load = (project: string, organizationId: string) => {
			infisical.projects[project] = { secrets: { KEY: project } };
			const scope = scopeOf(project, { organizationId });
			return fetchScopeSecrets(scope);
		};
		await Promise.all([load("p1", "org-b"), load("p2", "org-c")]);

		infisical.expireExchanges();
		expect(
			await Promise.all([load("p3", "org-b"), load("p4", "org-c")]),
		).toEqual([{ KEY: "p3" }, { KEY: "p4" }]);

		infisical.expireExchanges();
		expect(await load("p5", "org-b")).toEqual({ KEY: "p5" });

		// The session too this time, after a new login. The retry before it
		// had ended in another error.
		infisical.expireExchanges();
		const missing = scopeOf("gone", { organizationId: "org-b" });
		await expect(fetchScopeSecrets(missing)).rejects.toThrow("HTTP 404");
		infisical.expireExchanges();
		infisical.rotateSession();
		expect(await load("p6", "org-b")).toEqual({ KEY: "p6" });
	});

	it("is exchanged again for an organization the login search found", async () => {
		const infisical = start({
			cliOrganization: "org-a",
			organizations: ["org-a", "org-b"],
			projectOrganizations: { p1: "org-b", p2: "org-b", p3: "org-b" },
		});
		const load = (project: string) => {
			infisical.projects[project] = { secrets: { KEY: project } };
			return fetchScopeSecrets(scopeOf(project));
		};
		// Each finds the owner by itself: both still hold the exchanged token.
		await Promise.all([load("p1"), load("p2")]);

		infisical.expireExchanges();
		expect(await load("p3")).toEqual({ KEY: "p3" });
	});

	it("asks once, skips a redundant HTTP 401 retry when the CLI hands back the same token, and negative-caches the rejected token", async () => {
		const infisical = start();
		infisical.projects.p2 = { secrets: { B: "2" } };
		infisical.projects.p3 = { secrets: { C: "3" } };
		await fetchScopeSecrets(scopeOf("p1"));
		infisical.requests.length = 0;
		infisical.revokeSession();

		const error = await fetchScopeSecrets(scopeOf("p2")).catch(
			(caught: unknown) => caught,
		);

		expect(error).toBeInstanceOf(InfisicalLoginError);
		expect(describeSecretsError(error)).toContain("HTTP 401");
		expect(describeSecretsError(error)).toContain("infisical login");
		expect(infisical.cliCalls()).toHaveLength(2);
		// Skipped the 2nd HTTP 401 retry when `second === first`.
		expect(infisical.requests).toEqual(["GET /api/v4/secrets"]);

		// Subsequent scope in the same run hits the negative cache with zero HTTP or CLI calls.
		const nextError = await fetchScopeSecrets(scopeOf("p3")).catch(
			(caught: unknown) => caught,
		);
		expect(nextError).toBeInstanceOf(InfisicalLoginError);
		expect(infisical.cliCalls()).toHaveLength(2);
		expect(infisical.requests).toEqual(["GET /api/v4/secrets"]);
	});

	it("deduplicates concurrent HTTP 401 token refreshes across callers", async () => {
		const infisical = start();
		infisical.projects.p2 = { secrets: { B: "2" } };
		infisical.projects.p3 = { secrets: { C: "3" } };
		infisical.projects.p4 = { secrets: { D: "4" } };
		await fetchScopeSecrets(scopeOf("p1"));
		infisical.revokeSession();

		const results = await Promise.allSettled([
			fetchScopeSecrets(scopeOf("p2")),
			fetchScopeSecrets(scopeOf("p3")),
			fetchScopeSecrets(scopeOf("p4")),
		]);

		for (const result of results) {
			expect(result).toMatchObject({
				status: "rejected",
				reason: expect.any(InfisicalLoginError),
			});
		}
		// 1 initial token read + 1 shared refresh across all 3 concurrent 401 callers.
		expect(infisical.cliCalls()).toHaveLength(2);
	});
});

it("never loads disabled scopes, even with machine credentials and explicit app scopes", async () => {
	const infisical = start();
	const disabledApp: AppConfig = {
		port: 3000,
		devCommand: "true",
		secrets: false,
	};
	const defaults = { projectId: "p1", siteUrl: infisical.siteUrl };
	exportIdentity("right");

	expect(resolveScopes(false, defaults, {})[0]).toBeUndefined();
	expect(resolveScopes(defaults, false, {})[0]).toBeUndefined();
	expect(
		await loadAppSecrets(applySecretDefaults({ disabledApp }, defaults, {})),
	).toEqual({});
	const disabled = applySecretDefaults({ api: app("p1") }, false, {});
	expect(await loadAppSecrets(disabled)).toEqual({});
	expect(disabled.api.secrets).toBe(false);
	expect(infisical.requests).toEqual([]);
	expect(infisical.cliCalls()).toEqual([]);
});

it("does not reuse a machine-auth scope after credentials change", async () => {
	const infisical = start();
	const scope = scopeOf("p1");
	exportIdentity("right");
	await fetchScopeSecrets(scope);

	exportIdentity("wrong");
	await expect(fetchScopeSecrets(scope)).rejects.toThrow(
		"universal-auth login failed (HTTP 401)",
	);
	expect(infisical.cliCalls()).toEqual([]);
	expect(infisical.requests).toEqual([
		"POST /api/v1/auth/universal-auth/login",
		"GET /api/v4/secrets",
		"POST /api/v1/auth/universal-auth/login",
	]);
});

describe("an expired session", () => {
	it("stops the CLI's login flow at once and names the login", async () => {
		const infisical = start({ cliLogin: "prompt" });

		const startedAt = performance.now();
		const failure = await fetchScopeSecrets(scopeOf("p1")).catch(
			(error: unknown) => error,
		);
		const elapsedMs = performance.now() - startedAt;

		expect(failure).toBeInstanceOf(InfisicalLoginError);
		expect(failure).toMatchObject({ code: "INFISICAL_AUTH_EXPIRED" });
		expect(describeSecretsError(failure)).toBe(
			`INFISICAL_AUTH_EXPIRED: The Infisical session for ${infisical.siteUrl} has expired: the CLI asked for a login. Run \`infisical login --domain=${infisical.siteUrl}\` or configure a Machine Identity.`,
		);
		// Under the CLI timeout: the prompt ended it, not the 2 s bound.
		expect(elapsedMs).toBeLessThan(2_000);
		expect(infisical.requests).toEqual([]);
	});

	it("bounds a CLI that waits on a login without a word", async () => {
		const infisical = start({ cliLogin: "hang" });

		const failure = await fetchScopeSecrets(scopeOf("p1")).catch(
			(error: unknown) => error,
		);

		expect(failure).toBeInstanceOf(InfisicalLoginError);
		expect(describeSecretsError(failure)).toContain(
			`did not answer within 2s for ${infisical.siteUrl}`,
		);
	});
});

describe("a failure that no login fixes", () => {
	/** A site that refuses connections: a server that has stopped. */
	function unreachableSite(): string {
		const server = Bun.serve({ port: 0, fetch: () => new Response() });
		const siteUrl = `http://localhost:${server.port}`;
		server.stop(true);
		return siteUrl;
	}

	for (const cli of [{ cliLogin: "hang" }, { cliFails: true }] as const) {
		it(`warns and goes on when the CLI ${"cliLogin" in cli ? "times out" : "fails"} and the site is unreachable`, async () => {
			const infisical = start(cli);
			const siteUrl = unreachableSite();
			const apps = { api: app("p1", { secrets: { siteUrl } }) };

			await ensureSecretsSession([scopeOf("p1", { siteUrl })]);
			const { result, warnings } = await warningsOf(() => loadAppSecrets(apps));

			expect(result).toEqual({ api: {} });
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain(`Infisical at ${siteUrl} is unreachable`);
			expect(warnings[0]).not.toContain("infisical login");
			// The session check found the site unreachable; the fetch does not
			// wait out the CLI and the probe again.
			expect(infisical.cliCalls()).toHaveLength(1);
		});
	}

	it("names the project and the session's organization on a 403", async () => {
		start({ cliOrganization: "org-a", forbiddenProjects: ["p1"] });

		const { result, warnings } = await warningsOf(() =>
			loadAppSecrets({ api: app("p1") }),
		);

		expect(result).toEqual({ api: {} });
		expect(warnings[0]).toContain(
			"Infisical refused a session in organization org-a access to project p1 (HTTP 403).",
		);
		expect(warnings[0]).toContain("Fix: set secrets.organizationId");
		expect(warnings[0]).not.toContain("infisical login");
	});
});

describe("ensureSecretsSession", () => {
	it("shares its one CLI run with the fetches that follow", async () => {
		const infisical = start();
		const scope = scopeOf("p1");

		await ensureSecretsSession([scope, scopeOf("p2")]);
		await fetchScopeSecrets(scope);

		expect(infisical.cliCalls()).toHaveLength(1);
	});

	it("throws the login for a site without a session", async () => {
		const infisical = start({ cliFails: true });
		await expect(ensureSecretsSession([scopeOf("p1")])).rejects.toThrow(
			`No Infisical session for ${infisical.siteUrl}.`,
		);
	});

	it("needs no CLI for a machine identity", async () => {
		const infisical = start({ cliFails: true });
		exportIdentity("right");
		await ensureSecretsSession([scopeOf("p1")]);
		expect(infisical.cliCalls()).toEqual([]);
	});

	it("leaves a CLI that cannot start to the fetch's warning", async () => {
		const infisical = start();
		const notExecutable = join(infisical.home, "not-executable");
		writeFileSync(notExecutable, "");
		process.env.BUNCARGO_INFISICAL_PATH = notExecutable;

		await ensureSecretsSession([scopeOf("p1")]);
		await expect(fetchScopeSecrets(scopeOf("p1"))).rejects.toThrow(
			"The Infisical CLI is not installed.",
		);
	});
});
