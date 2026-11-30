import { afterEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDevEnvironment } from ".";
import { egressExemptHosts } from "./env-vars";

const BIN = join(import.meta.dir, "../cli/bin.ts");
const roots: string[] = [];

function checkout(): string {
	const root = mkdtempSync(join(tmpdir(), "buncargo-env-vars-"));
	roots.push(root);
	writeFileSync(join(root, ".env"), "DECLARED=from-file\n");
	writeFileSync(
		join(root, "dev.config.ts"),
		`export default {
	projectPrefix: "envvars",
	services: {},
	apps: { web: { port: 3000, devCommand: false } },
	options: { envFiles: [".env"] },
};
`,
	);
	return root;
}

afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

it("prints the declared input in env, and none of the rest of the shell", async () => {
	const root = checkout();
	const child = Bun.spawn([process.execPath, BIN, "env"], {
		cwd: root,
		env: { ...process.env, SOME_TOKEN: "exported", DECLARED: "from-shell" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(stderr).toBe("");
	expect(exitCode).toBe(0);
	const { vars } = JSON.parse(stdout) as { vars: Record<string, string> };
	expect(vars.DECLARED).toBe("from-shell");
	expect(vars).not.toHaveProperty("SOME_TOKEN");
	expect(vars).not.toHaveProperty("PWD");
});

it("gives the same fingerprint whatever the shell's PWD and SHLVL", () => {
	const root = checkout();
	const saved = { PWD: process.env.PWD, SHLVL: process.env.SHLVL };
	try {
		const fingerprints = ["/a", "/b"].map((pwd, index) => {
			process.env.PWD = pwd;
			process.env.SHLVL = String(index + 1);
			const env = createDevEnvironment(
				{
					projectPrefix: "envvars",
					services: {},
					apps: { web: { port: 3000, devCommand: false } },
					options: { envFiles: [".env"] },
				},
				{ root },
			);
			return env.buildEnvFingerprint("web");
		});
		expect(fingerprints[0]).toBe(fingerprints[1]);
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	}
});

it("lets an app's own staticEnv win over an integration's appEnv", () => {
	// D10: the user's values win everywhere. Firebase's per-checkout TMPDIR
	// used to replace the one the app's config set.
	const env = createDevEnvironment(
		{
			projectPrefix: "envvars",
			services: {},
			apps: {
				web: {
					port: 3000,
					devCommand: false,
					staticEnv: { TMPDIR: "/mine" },
				},
			},
			integrations: [
				{
					name: "tmp",
					appEnv: () => ({ TMPDIR: "/integration", ADDED: "yes" }),
				},
			],
		},
		{ root: checkout() },
	);

	// An integration's names are not in the app's typed env.
	const vars: Record<string, string> = env.buildAppEnvVars("web");
	expect(vars.TMPDIR).toBe("/mine");
	expect(vars.ADDED).toBe("yes");
});

it("exempts every name of this machine from the egress proxy, BUNCARGO_URL_HOST included", () => {
	expect(
		egressExemptHosts({
			localIp: "100.89.253.6",
			tld: "test",
			tailscaleUrls: { web: "https://worker.tail.ts.net:8443", bad: "nope" },
			urlHost: "worker.tail.ts.net",
		}),
	).toEqual([
		"100.89.253.6",
		".test",
		"worker.tail.ts.net",
		"worker.tail.ts.net",
	]);
	expect(egressExemptHosts({ tld: "localhost" })).toEqual([]);
});
