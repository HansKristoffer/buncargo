import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "../core/test-env.testing";
import type { AnyDevEnvironment, CheckContext } from "../types";
import {
	checkFailureError,
	describeCheckFailures,
	isWarning,
	runChecks,
} from "./checks";

const ctx: CheckContext = {
	root: "/repo",
	env: {} as AnyDevEnvironment,
};

describe("runChecks", () => {
	it("reports every result, with a detail when a check gives one", async () => {
		const results = await runChecks(
			[
				{ name: "ok", check: () => true },
				{ name: "types", check: async () => false, fix: "bun run codegen" },
				{
					name: "bun",
					severity: "warning",
					check: () => ({ ok: false, detail: "running 1.2.0" }),
				},
			],
			ctx,
		);
		expect(
			results.map((result) => [result.check.name, result.ok, result.detail]),
		).toEqual([
			["ok", true, undefined],
			["types", false, undefined],
			["bun", false, "running 1.2.0"],
		]);
		expect(
			results.filter(isWarning).map((result) => result.check.name),
		).toEqual(["bun"]);
	});

	// A warning check that passes is no warning; one result's severity wins
	// over its check's.
	it("gives only a failure a severity", async () => {
		const results = await runChecks(
			[
				{ name: "bun", severity: "warning", check: () => true },
				{
					name: "login",
					check: () => ({ ok: false, severity: "warning" }),
				},
				{ name: "types", check: () => false },
			],
			ctx,
		);
		expect(results.map(isWarning)).toEqual([false, true, false]);
		expect(results[2]).toMatchObject({ ok: false, severity: "error" });
	});

	// A precondition that cannot even be evaluated is not met.
	it("counts a check that throws as failed", async () => {
		const [result] = await runChecks(
			[
				{
					name: "broken",
					check: () => {
						throw new Error("boom");
					},
				},
			],
			ctx,
		);
		expect(result).toMatchObject({ ok: false, detail: "boom" });
	});

	it("hands each check the root and environment", async () => {
		let seen: CheckContext | undefined;
		await runChecks(
			[
				{
					name: "root",
					check: (checkCtx) => {
						seen = checkCtx;
						return true;
					},
				},
			],
			ctx,
		);
		expect(seen).toBe(ctx);
	});
});

describe("checkFailureError", () => {
	it("names every fix and points at setup", () => {
		const error = checkFailureError([
			{
				check: { name: "types", check: () => false, fix: "bun run codegen" },
				ok: false,
				severity: "error",
			},
			{
				check: { name: "env", check: () => false },
				ok: false,
				severity: "error",
			},
			{
				check: {
					name: "toml",
					check: () => false,
					fix: () => {},
					fixDescription: "patch shopify.app.toml",
				},
				ok: false,
				detail: "web_directories is empty",
				severity: "error",
			},
		]);
		expect(error.message).toBe("3 checks failed before starting:");
		expect(error.hints).toEqual([
			"types: run `bun run codegen`",
			"env",
			"toml (web_directories is empty): patch shopify.app.toml",
			"Or run `bunx buncargo setup` to run every fix.",
		]);
		expect(describeCheckFailures([])).toEqual([]);
	});
});

describe("dependencies check", () => {
	it("fails a checkout that declares dependencies but never installed them", async () => {
		const { mkdtemp, mkdir, rm, writeFile } = await import("node:fs/promises");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const { allChecks } = await import("./core-checks");
		const root = await mkdtemp(join(tmpdir(), "buncargo-deps-"));
		try {
			await writeFile(
				join(root, "package.json"),
				JSON.stringify({ devDependencies: { typescript: "5" } }),
			);
			const env = { root, services: {}, apps: {} } as AnyDevEnvironment;
			const deps = allChecks(env, undefined).filter(
				(check) => check.name === "Dependencies are installed",
			);
			expect(deps).toHaveLength(1);
			const context = { root, env };
			expect((await runChecks(deps, context))[0]).toMatchObject({
				ok: false,
				detail: "no node_modules",
			});
			await mkdir(join(root, "node_modules"));
			expect((await runChecks(deps, context))[0]?.ok).toBe(true);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("loopback URLs check", () => {
	// Joined with "; " the warning was kilobytes on one line, and it fired in a
	// fresh worktree whose ports were never allocated.
	async function loopbackWarning(provenance: "hash" | "claim") {
		const { allChecks } = await import("./core-checks");
		const env = {
			root: "/nonexistent-buncargo-checkout",
			services: {},
			apps: {},
			links: {},
			ports: { api: 3000, web: 5173 },
			portOffsetProvenance: provenance,
			buildEnvVars: () => ({
				API_URL: "http://localhost:3100",
				WEB_URL: "http://localhost:5273/app",
			}),
		} as unknown as AnyDevEnvironment;
		const checks = allChecks(env, undefined).filter(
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
		const { describeSecretsFailures } = await import("./core-checks");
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

	// Kanpla: one refusal per folder, each naming its own path, printed four times.
	it("groups causes that differ only in the folder they name", async () => {
		const { describeSecretsFailures } = await import("./core-checks");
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
	it("fails fast with INFISICAL_AUTH_EXPIRED instead of spawning infisical login in CI/headless shells", async () => {
		const { allChecks } = await import("./core-checks");
		const { InfisicalLoginError } = await import("../core/secrets/errors");
		const execCalls: Array<{ cmd: string; opts: unknown }> = [];
		const env = {
			root: "/repo",
			services: {},
			apps: {},
			secrets: { projectId: "p1", siteUrl: "https://eu.infisical.com" },
			exec: async (cmd: string, opts?: unknown) => {
				execCalls.push({ cmd, opts });
				return { exitCode: 0 };
			},
		} as unknown as AnyDevEnvironment;
		const check = allChecks(env, undefined).find(
			(item) => item.name === "Infisical secrets are readable",
		);
		expect(check).toBeDefined();
		expect(typeof check?.fix).toBe("function");

		const savedCi = process.env.CI;
		process.env.CI = "true";
		try {
			const failure = await Promise.resolve()
				.then(() =>
					typeof check?.fix === "function"
						? check.fix({ root: "/repo", env })
						: undefined,
				)
				.catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(InfisicalLoginError);
			expect((failure as { message: string }).message).toContain(
				"INFISICAL_AUTH_EXPIRED:",
			);
			expect((failure as { message: string }).message).toContain(
				"configure a Machine Identity",
			);
			expect(execCalls).toEqual([]);
		} finally {
			if (savedCi === undefined) delete process.env.CI;
			else process.env.CI = savedCi;
		}
	});

	it("passes secrets: false when running infisical login interactively so exec does not fail prefetching", async () => {
		const { allChecks } = await import("./core-checks");
		const { CI_ENV_VARS } = await import("../core/runtime-flags");
		const execCalls: Array<{ cmd: string; opts: unknown }> = [];
		const env = {
			root: "/repo",
			services: {},
			apps: {},
			secrets: { projectId: "p1", siteUrl: "https://eu.infisical.com" },
			exec: async (cmd: string, opts?: unknown) => {
				execCalls.push({ cmd, opts });
				return { exitCode: 0 };
			},
		} as unknown as AnyDevEnvironment;
		const check = allChecks(env, undefined).find(
			(item) => item.name === "Infisical secrets are readable",
		);
		const savedCi = CI_ENV_VARS.map((k) => [k, process.env[k]] as const);
		for (const k of CI_ENV_VARS) delete process.env[k];
		const stdinDesc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
		const stdoutDesc = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		Object.defineProperty(process.stdin, "isTTY", {
			value: true,
			configurable: true,
		});
		Object.defineProperty(process.stdout, "isTTY", {
			value: true,
			configurable: true,
		});
		try {
			if (typeof check?.fix === "function") {
				await check.fix({ root: "/repo", env });
			}
			expect(execCalls).toEqual([
				{
					cmd: "infisical login --domain=https://eu.infisical.com",
					opts: { verbose: true, throwOnError: false, secrets: false },
				},
			]);
		} finally {
			for (const [k, v] of savedCi) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
			if (stdinDesc) Object.defineProperty(process.stdin, "isTTY", stdinDesc);
			else delete (process.stdin as { isTTY?: boolean }).isTTY;
			if (stdoutDesc)
				Object.defineProperty(process.stdout, "isTTY", stdoutDesc);
			else delete (process.stdout as { isTTY?: boolean }).isTTY;
		}
	});
});

describe('node: "project" in doctor', () => {
	it("names the chosen Node, and judges the egress guard's Node check by it", async () => {
		const { allChecks } = await import("./core-checks");
		const env = {
			root: "/checkout",
			services: {},
			apps: {},
			projectNode: {
				pin: { spec: "v22", source: ".nvmrc" },
				install: {
					version: "22.20.0",
					binDir: "/nvm/v22.20.0/bin",
					manager: "nvm",
				},
			},
		} as unknown as AnyDevEnvironment;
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

	// Doctor's own pin reader took numeric pins only, so `lts/*` went unchecked.
	it("checks an lts/* pin with the setting off", async () => {
		const { allChecks } = await import("./core-checks");
		const root = mkdtempSync(join(tmpdir(), "buncargo-lts-pin-"));
		try {
			writeFileSync(join(root, ".nvmrc"), "lts/*\n");
			const env = {
				root,
				services: {},
				apps: {},
			} as unknown as AnyDevEnvironment;
			expect(allChecks(env, undefined).map((check) => check.name)).toContain(
				"Node lts/* (.nvmrc)",
			);
		} finally {
			removeTempDir(root);
		}
	});

	it("warns with the lookup's reason when no install matches", async () => {
		const { allChecks } = await import("./core-checks");
		const env = {
			root: "/checkout",
			services: {},
			apps: {},
			projectNode: {
				pin: { spec: "22", source: ".nvmrc" },
				problem:
					"No Node 22 (.nvmrc) installed under nvm; run `nvm install 22`",
			},
		} as unknown as AnyDevEnvironment;
		const check = allChecks(env, undefined).find(
			(item) => item.name === "Node 22 (.nvmrc) is installed",
		);
		if (!check) throw new Error("missing the project Node check");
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
		const { allChecks } = await import("./core-checks");
		const root = mkdtempSync(join(tmpdir(), "buncargo-watch-check-"));
		try {
			const env = {
				root,
				services: {},
				apps: { admin: { cwd: "apps/backend", watch: { paths: ["src"] } } },
			} as unknown as AnyDevEnvironment;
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
		} finally {
			removeTempDir(root);
		}
	});

	it("adds no check when nothing is watched", async () => {
		const { allChecks } = await import("./core-checks");
		const env = {
			root: "/repo",
			services: {},
			apps: {},
		} as unknown as AnyDevEnvironment;
		expect(
			allChecks(env, undefined).some(
				(item) => item.name === "watch.paths exist",
			),
		).toBe(false);
	});
});
