import { expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { useFakeInfisical } from "../core/secrets/fake-infisical.testing";
import { loadAppSecrets } from "../core/secrets/index";
import { fakeBinary, until, useTempHome } from "../core/test-env.testing";
import { preflightStartSecrets } from "./prefetch-secrets";

// The CLI lock and the session cache live under HOME: each test its own.
const home = useTempHome();
const fakeInfisical = useFakeInfisical();
/** No app has a `required` key: only the fetches are under test. */
const nothingRequired = {
	requiredApps: {},
	appEnv: () => ({}),
	extraScopes: [],
};

it("prefetches distinct app, seed and migration scopes that consumers share", async () => {
	const fake = fakeInfisical({ holdRequests: true });
	for (const project of ["app", "seed", "migration"])
		fake.projects[project] = { secrets: { KEY: project } };
	const apps = {
		web: {
			port: 3000,
			devCommand: "true",
			secrets: { projectId: "app", siteUrl: fake.siteUrl },
		},
		duplicate: {
			port: 3001,
			devCommand: "true",
			secrets: { projectId: "app", siteUrl: fake.siteUrl },
		},
	};
	const listRequests = () =>
		fake.requests.filter((request) => request === "GET /api/v4/secrets");
	const pending = preflightStartSecrets({
		...nothingRequired,
		apps,
		defaults: { siteUrl: fake.siteUrl },
		seed: { projectId: "seed" },
		includeSeed: true,
		migrations: [
			{
				name: "migration",
				command: "true",
				secrets: { projectId: "migration" },
			},
		],
	});
	const consumer = loadAppSecrets(apps, undefined);
	await until(() => listRequests().length >= 3, {
		what: "three held scope fetches",
		timeoutMs: 3000,
	});
	fake.release();
	await pending;
	expect(await consumer).toEqual({
		web: { KEY: "app" },
		duplicate: { KEY: "app" },
	});
	expect(await loadAppSecrets(apps, undefined)).toEqual({
		web: { KEY: "app" },
		duplicate: { KEY: "app" },
	});
	expect(listRequests()).toHaveLength(3);
	expect(fake.cliCalls()).toHaveLength(1);
});

it("aborts the CLI fetch and releases its machine lock", async () => {
	const fake = fakeInfisical();
	const marker = join(fake.home, "started");
	// Hangs once it has recorded its pid, well inside the CLI's own timeout.
	fakeBinary(
		dirname(fake.cliPath),
		basename(fake.cliPath),
		`echo $$ > '${marker}'\nexec sleep 60\n`,
	);
	const controller = new AbortController();
	try {
		const pending = preflightStartSecrets({
			...nothingRequired,
			apps: {},
			defaults: { projectId: "p1", siteUrl: fake.siteUrl },
			includeSeed: true,
			migrations: [],
			signal: controller.signal,
		});
		await until(() => existsSync(marker), { what: "the CLI to start" });
		controller.abort(new Error("cancelled"));
		const [result] = await Promise.allSettled([pending]);
		expect(result?.status).toBe("rejected");
		expect(existsSync(join(home(), ".buncargo", "infisical-cli.lock"))).toBe(
			false,
		);
		const pid = Number(await Bun.file(marker).text());
		expect(() => process.kill(pid, 0)).toThrow();
	} finally {
		controller.abort();
	}
});

it("reports a failed prefetched scope only once when consumers retry", async () => {
	// Signed in, but the project does not exist: a warning, not a stop.
	const fake = fakeInfisical();
	const warn = console.warn;
	const warnings: string[] = [];
	console.warn = (message) => warnings.push(String(message));
	const apps = {
		web: {
			port: 3000,
			devCommand: "true",
			secrets: { projectId: "p1", siteUrl: fake.siteUrl },
		},
	};
	try {
		await preflightStartSecrets({
			...nothingRequired,
			apps,
			includeSeed: false,
			migrations: [],
		});
		expect(warnings).toEqual([]);
		expect(await loadAppSecrets(apps, undefined)).toEqual({ web: {} });
		expect(await loadAppSecrets(apps, undefined)).toEqual({ web: {} });
		expect(warnings).toHaveLength(1);
	} finally {
		console.warn = warn;
	}
});

it("does not prefetch disabled apps, commands or environments", async () => {
	const fake = fakeInfisical();
	const scope = { projectId: "must-not-fetch", siteUrl: fake.siteUrl };
	const disabled = { port: 3000, devCommand: "true", secrets: false as const };

	await preflightStartSecrets({
		...nothingRequired,
		apps: { disabled },
		defaults: scope,
		includeSeed: true,
		seed: false,
		migrations: [{ name: "offline", command: "true", secrets: false }],
	});
	await preflightStartSecrets({
		...nothingRequired,
		apps: { api: { ...disabled, secrets: scope } },
		defaults: false,
		includeSeed: true,
		seed: scope,
		migrations: [{ name: "offline", command: "true", secrets: scope }],
	});
	expect(fake.requests).toEqual([]);
	expect(fake.cliCalls()).toEqual([]);
});
