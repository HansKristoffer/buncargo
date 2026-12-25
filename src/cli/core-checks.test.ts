import { describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as prompt from "../core/prompt";
import { InfisicalLoginError } from "../core/secrets/errors";
import {
	type EnvOverrides,
	NOT_CI,
	useTempDirs,
	withEnv,
} from "../core/test-env.testing";
import type { AnyDevEnvironment } from "../types";
import { describeCheckFailures, runChecks } from "./checks";
import { allChecks, describeSecretsFailures } from "./core-checks";

const tempDir = useTempDirs();

/** A checkout with no services or apps, but for `members`. */
function environment(members: Record<string, unknown>): AnyDevEnvironment {
	return {
		root: "/repo",
		services: {},
		apps: {},
		...members,
	} as unknown as AnyDevEnvironment;
}

function checkNamed(env: AnyDevEnvironment, name: string) {
	const check = allChecks(env, undefined, {}).find(
		(item) => item.name === name,
	);
	if (!check) throw new Error(`no check named ${name}`);
	return check;
}

describe("dependencies check", () => {
	it("fails a checkout that declares dependencies but never installed them", async () => {
		const root = tempDir("buncargo-deps-");
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({ devDependencies: { typescript: "5" } }),
		);
		const env = environment({ root });
		const deps = allChecks(env, undefined, {}).filter(
			(check) => check.name === "Dependencies are installed",
		);
		expect(deps).toHaveLength(1);
		const context = { root, env };
		expect((await runChecks(deps, context))[0]).toMatchObject({
			ok: false,
			detail: "no node_modules",
		});
		mkdirSync(join(root, "node_modules"));
		expect((await runChecks(deps, context))[0]?.ok).toBe(true);
	});
});

describe("loopback URLs check", () => {
	async function loopbackWarning(provenance: "hash" | "claim") {
		const env = environment({
			root: "/nonexistent-buncargo-checkout",
			links: {},
			ports: { api: 3000, web: 5173 },
			portOffsetProvenance: provenance,
			buildEnvVars: () => ({
				API_URL: "http://localhost:3100",
				WEB_URL: "http://localhost:5273/app",
			}),
		});
		const checks = allChecks(env, undefined, {}).filter(
			(check) => check.name === "Loopback URLs point at this checkout",
		);
		const results = await runChecks(checks, { root: env.root, env });
		return describeCheckFailures(results.filter((result) => !result.ok));
	}

	it("lists each stray variable on a line of its own", async () => {
		const [warning] = await loopbackWarning("claim");
		const lines = warning?.split("\n") ?? [];
		expect(lines[0]).toBe("Loopback URLs point at this checkout:");
		expect(lines.slice(1).map((line) => line.trim().split(" ")[0])).toEqual([
			"API_URL",
			"WEB_URL",
		]);
		expect(lines[1]).toContain(
			"`buncargo env set API_URL=http://localhost:3000`",
		);
	});

	it("says nothing before the checkout has allocated its ports", async () => {
		expect(await loopbackWarning("hash")).toEqual([]);
	});
});

describe("describeSecretsFailures", () => {
	it("says one cause once, then every scope it refused", async () => {
		const refused = "Infisical refused the login (403)";
		expect(
			describeSecretsFailures([
				{ scope: "p1/dev/backend", cause: refused },
				{ scope: "p1/dev/frontend", cause: refused },
				{ scope: "p1/dev/api", cause: "not found" },
			]).split("\n"),
		).toEqual([
			refused,
			"  for p1/dev/backend, p1/dev/frontend",
			"not found",
			"  for p1/dev/api",
		]);
		expect(describeSecretsFailures([{ scope: "p1/dev", cause: refused }])).toBe(
			`p1/dev: ${refused}`,
		);
	});

	it("groups causes that differ only in the folder they name", async () => {
		const refusal = (path: string) =>
			`Infisical refused access (HTTP 403). Fix: check that this login can read environment "dev" and path "${path}" of project p1.`;
		const failure = (path: string) => ({
			scope: `p1/dev${path}`,
			path,
			cause: refusal(path),
		});
		expect(
			describeSecretsFailures([
				failure("/backend"),
				failure("/frontend"),
				failure("/api"),
			]).split("\n"),
		).toEqual([
			'Infisical refused access (HTTP 403). Fix: check that this login can read environment "dev" and each path below of project p1.',
			"  for p1/dev/backend, p1/dev/frontend, p1/dev/api",
		]);
		expect(
			describeSecretsFailures([
				failure("/backend"),
				{ scope: "p1/dev/x", cause: "gone" },
			]).split("\n")[0],
		).toBe(refusal("/backend"));
	});
});

describe("infisical setup check fix", () => {
	/** Run the fix in a terminal or outside one; the commands it ran, and its error. */
	async function fixLogin(terminal: boolean, env: EnvOverrides) {
		const execCalls: { cmd: string; opts: unknown }[] = [];
		const checkout = environment({
			secrets: { projectId: "p1", siteUrl: "https://eu.infisical.com" },
			exec: async (cmd: string, opts?: unknown) => {
				execCalls.push({ cmd, opts });
				return { exitCode: 0 };
			},
		});
		const { fix } = checkNamed(checkout, "Infisical secrets are readable");
		if (typeof fix !== "function") throw new Error("the fix is no function");

		const interactive = spyOn(prompt, "isInteractive").mockReturnValue(
			terminal,
		);
		try {
			await withEnv(env, async () => fix({ root: "/repo", env: checkout }));
			return { execCalls };
		} catch (error) {
			return { execCalls, error };
		} finally {
			interactive.mockRestore();
		}
	}

	it.each([
		["in CI", true, { CI: "true" }],
		["without a terminal", false, NOT_CI],
	])(
		"fails fast instead of asking for a login %s",
		async (_name, terminal, env) => {
			const { execCalls, error } = await fixLogin(terminal, env);
			expect(error).toBeInstanceOf(InfisicalLoginError);
			expect((error as Error).message).toContain("INFISICAL_AUTH_EXPIRED:");
			expect((error as Error).message).toContain(
				"configure a Machine Identity",
			);
			expect(execCalls).toEqual([]);
		},
	);

	it("runs infisical login with secrets: false, so exec does not fail prefetching", async () => {
		expect(await fixLogin(true, NOT_CI)).toEqual({
			execCalls: [
				{
					cmd: "infisical login --domain=https://eu.infisical.com",
					opts: { verbose: true, secrets: false },
				},
			],
		});
	});
});

describe('node: "project" in doctor', () => {
	it("names the chosen Node, and judges the egress guard's Node check by it", async () => {
		const env = environment({
			projectNode: {
				pin: { spec: "v22", source: ".nvmrc" },
				install: {
					version: "22.20.0",
					binDir: "/nvm/v22.20.0/bin",
					manager: "nvm",
				},
			},
		});
		const checks = allChecks(env, undefined, { egressGuardEnabled: true });
		const names = checks.map((check) => check.name);
		expect(names).toContain("Runs on Node 22.20.0 (nvm, .nvmrc v22)");

		const proxy = checks.filter(
			(check) =>
				check.name === "Node supports NODE_USE_ENV_PROXY (egressGuard)",
		);
		const [result] = await runChecks(proxy, { root: env.root, env });
		expect(result).toMatchObject({ ok: false });
		expect(result?.detail).toContain("Node 22.20.0 ignores NODE_USE_ENV_PROXY");
	});

	it("checks an lts/* pin with the setting off", async () => {
		const root = tempDir("buncargo-lts-pin-");
		writeFileSync(join(root, ".nvmrc"), "lts/*\n");
		const env = environment({ root });
		expect(allChecks(env, undefined, {}).map((check) => check.name)).toContain(
			"Node lts/* (.nvmrc)",
		);
	});

	it("warns with the lookup's reason when no install matches", async () => {
		const env = environment({
			projectNode: {
				pin: { spec: "22", source: ".nvmrc" },
				problem:
					"No Node 22 (.nvmrc) installed under nvm; run `nvm install 22`",
			},
		});
		const check = checkNamed(env, "Node 22 (.nvmrc) is installed");
		const [result] = await runChecks([check], { root: env.root, env });
		expect(result).toMatchObject({
			ok: false,
			severity: "warning",
			detail: "No Node 22 (.nvmrc) installed under nvm; run `nvm install 22`",
		});
	});
});

describe("watch.paths check", () => {
	it("warns about an app's or a task's watch path that names nothing, with its base", async () => {
		const root = tempDir("buncargo-watch-check-");
		const env = environment({
			root,
			apps: { admin: { cwd: "apps/backend", watch: { paths: ["src"] } } },
		});
		const check = allChecks(env, undefined, {
			tasks: {
				routes: { app: "admin", watch: { paths: ["pages-tanstack"] } },
				own: { cwd: "tools", watch: { paths: ["."] } },
			},
		}).find((item) => item.name === "watch.paths exist");
		expect(check?.severity).toBe("warning");

		const [result] = await runChecks(check ? [check] : [], { root, env });
		expect(result?.ok).toBe(false);
		expect(result?.detail).toBe(
			'apps.admin.watch.paths "src": apps/backend/src does not exist (relative to the app\'s cwd apps/backend); ' +
				'tasks.routes.watch.paths "pages-tanstack": apps/backend/pages-tanstack does not exist (relative to app admin\'s cwd apps/backend); ' +
				'tasks.own.watch.paths ".": tools does not exist (relative to the task\'s cwd tools). Changes there are never seen.',
		);
	});

	it("adds no check when nothing is watched", async () => {
		const env = environment({});
		expect(
			allChecks(env, undefined, {}).some(
				(item) => item.name === "watch.paths exist",
			),
		).toBe(false);
	});
});
