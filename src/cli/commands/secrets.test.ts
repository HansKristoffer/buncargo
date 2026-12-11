import { beforeEach, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { startFakeInfisical } from "../../core/secrets/fake-infisical.testing";
import { NOT_CI, useTempDirs } from "../../core/test-env.testing";
import { runCli, spawnCli } from "../cli.testing";

const tempDir = useTempDirs();
let dir: string;

beforeEach(() => {
	dir = tempDir("buncargo-secrets-cli-");
});

/** `buncargo secrets ls` in a project with `config`, under its own HOME. */
function secretsLs(config: string, args: string[]) {
	writeFileSync(
		join(dir, "dev.config.ts"),
		`export default { projectPrefix: "secrets", services: {}, ${config} };`,
	);
	const result = runCli(dir, ["secrets", "ls", ...args], {
		env: { ...NOT_CI, HOME: join(dir, "home") },
	});
	return { code: result.exitCode, stderr: result.stderr };
}

/** `buncargo secrets <args>` against a fake Infisical, without blocking it. */
async function secretsAgainst(
	infisical: ReturnType<typeof startFakeInfisical>,
	args: string[],
	exported: Record<string, string> = {},
) {
	const result = await spawnCli(dir, ["secrets", ...args], {
		env: {
			...NOT_CI,
			...exported,
			HOME: infisical.home,
			BUNCARGO_INFISICAL_PATH: infisical.cliPath,
			INFISICAL_CLIENT_ID: undefined,
			INFISICAL_CLIENT_SECRET: undefined,
		},
	});
	return {
		code: result.exitCode,
		stdout: Bun.stripANSI(result.stdout),
		stderr: Bun.stripANSI(result.stderr),
	};
}

const apps = `apps: { api: { port: 3000, devCommand: "true" }, web: { port: 3001, devCommand: "true", secrets: false } }`;

it("names the apps when --app is unknown", () => {
	const { code, stderr } = secretsLs(apps, ["--app=nope"]);
	expect(code).toBe(1);
	expect(stderr).toContain(
		'Unknown app "nope". Apps in dev.config.ts: api, web.',
	);
});

it("names the config change that gives an app a scope", () => {
	const withDefaults = `secrets: { projectId: "p1" }, ${apps}`;
	expect(secretsLs(withDefaults, ["--app=api"]).stderr).toContain(
		"Add apps.api.secrets: {} to dev.config.ts",
	);
	expect(secretsLs(apps, ["--app=api"]).stderr).toContain(
		"Set apps.api.secrets.projectId, or secrets.projectId for every app",
	);
	expect(secretsLs(withDefaults, ["--app=web"]).stderr).toContain(
		"dev.config.ts sets apps.web.secrets: false",
	);
});

/** `secrets ls --app=api` against a fake Infisical requiring `required`. */
async function secretsLsAgainst(
	infisical: ReturnType<typeof startFakeInfisical>,
	required: string[],
	exported: Record<string, string> = {},
) {
	writeFileSync(
		join(dir, "dev.config.ts"),
		`export default { projectPrefix: "secrets", services: {}, secrets: { projectId: "p1", siteUrl: ${JSON.stringify(infisical.siteUrl)} }, apps: { api: { port: 3000, devCommand: "true", secrets: { required: ${JSON.stringify(required)} } } } };`,
	);
	const { code, stdout, stderr } = await secretsAgainst(
		infisical,
		["ls", "--app=api"],
		exported,
	);
	return { code, output: stdout + stderr };
}

// `dev` refuses on a key that is empty everywhere and starts with one only
// the computed env provides; `secrets ls` has to say the same.
it("judges required keys the way dev does", async () => {
	const infisical = startFakeInfisical();
	infisical.projects.p1 = { secrets: { STRIPE_KEY: "sk" } };
	try {
		const computed = await secretsLsAgainst(infisical, [
			"STRIPE_KEY",
			"API_PORT",
		]);
		expect(computed.output).toMatch(/API_PORT\s+computed/);
		expect(computed.code).toBe(0);

		const blank = await secretsLsAgainst(infisical, ["STRIPE_KEY", "BLANK"], {
			BLANK: "",
		});
		expect(blank.output).toMatch(/BLANK\s+missing/);
		expect(blank.output).toContain("Required secrets are missing: BLANK");
		expect(blank.code).toBe(1);
	} finally {
		infisical.stop();
	}
}, 30_000);

it("lists layered scopes and honors --profile in secrets ls and secrets check", async () => {
	const infisical = startFakeInfisical();
	infisical.folders["p1:local:/backend"] = {
		secrets: { LOCAL_ONLY: "1", SHARED: "from-local" },
	};
	infisical.folders["p1:dev:/"] = {
		secrets: { ROOT_DEV: "1" },
	};
	infisical.folders["p1:dev:/backend"] = {
		secrets: { DEV_ONLY: "1", SHARED: "from-dev" },
	};
	infisical.folders["p1:prod:/functions"] = {
		secrets: { UNLEASH_A: "ua", PROD_BLOCKED: "nope" },
	};

	writeFileSync(
		join(dir, "dev.config.ts"),
		`export default {
			projectPrefix: "secrets",
			services: {},
			secrets: { projectId: "p1", environment: "local", siteUrl: ${JSON.stringify(infisical.siteUrl)} },
			apps: {
				backend: {
					port: 3000,
					devCommand: "true",
					secrets: [
						{ path: "/backend", required: ["SHARED"] },
						{ environment: "prod", path: "/functions", only: ["UNLEASH_A"], required: ["UNLEASH_A"] },
					],
				},
			},
			profiles: {
				dev: { secrets: { environment: "dev" } },
				offline: { secrets: false },
			},
		};`,
	);

	try {
		const localLs = await secretsAgainst(infisical, ["ls", "--app=backend"]);
		expect(localLs.code).toBe(0);
		expect(localLs.stdout).toContain("p1 local/backend");
		expect(localLs.stdout).toContain("p1 prod/functions");
		expect(localLs.stdout).toMatch(/LOCAL_ONLY\s+infisical/);
		expect(localLs.stdout).toMatch(/UNLEASH_A\s+infisical/);
		expect(localLs.stdout).not.toContain("PROD_BLOCKED");

		const devLs = await secretsAgainst(infisical, [
			"ls",
			"--app=backend",
			"--profile=dev",
		]);
		expect(devLs.code).toBe(0);
		expect(devLs.stdout).toContain("p1 dev/backend");
		expect(devLs.stdout).toContain("p1 prod/functions");
		expect(devLs.stdout).toMatch(/DEV_ONLY\s+infisical/);
		expect(devLs.stdout).not.toContain("LOCAL_ONLY");

		const devCheck = await secretsAgainst(infisical, [
			"check",
			"--json",
			"--profile=dev",
		]);
		expect(devCheck.code).toBe(0);
		const checkJson = JSON.parse(devCheck.stdout) as {
			ok: boolean;
			scopes: { environment: string; path: string }[];
		};
		expect(checkJson.ok).toBe(true);
		expect(
			checkJson.scopes.some(
				(s) => s.environment === "dev" && s.path === "/backend",
			),
		).toBe(true);
		expect(
			checkJson.scopes.some(
				(s) => s.environment === "prod" && s.path === "/functions",
			),
		).toBe(true);

		const offlineCheck = await secretsAgainst(infisical, [
			"check",
			"--json",
			"--profile=offline",
		]);
		expect(offlineCheck.code).toBe(0);
		expect(JSON.parse(offlineCheck.stdout).scopes).toEqual([]);
	} finally {
		infisical.stop();
	}
}, 30_000);

it("exits 2 (not 3) in secrets check when the CLI returns an expired token that Infisical rejects with HTTP 401", async () => {
	const infisical = startFakeInfisical();
	infisical.projects.p1 = { secrets: { KEY: "val" } };
	infisical.revokeSession();
	writeFileSync(
		join(dir, "dev.config.ts"),
		`export default {
			projectPrefix: "secrets",
			services: {},
			secrets: { projectId: "p1", siteUrl: ${JSON.stringify(infisical.siteUrl)} },
			apps: { api: { port: 3000, devCommand: "true", secrets: {} } },
		};`,
	);
	try {
		const check = await secretsAgainst(infisical, ["check", "--json"]);
		expect(check.code).toBe(2);
		const doc = JSON.parse(check.stdout) as {
			ok: boolean;
			exitCode: number;
			logins: string[];
		};
		expect(doc.ok).toBe(false);
		expect(doc.exitCode).toBe(2);
		expect(doc.logins).toEqual([
			`infisical login --domain=${infisical.siteUrl}`,
		]);
	} finally {
		infisical.stop();
	}
}, 30_000);
