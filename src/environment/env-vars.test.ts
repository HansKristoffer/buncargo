import { expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../cli/cli.testing";
import { useTempDirs } from "../core/test-env.testing";
import { createDevEnvironment } from ".";
import { egressExemptHosts } from "./env-vars";

const tempDir = useTempDirs();

function checkout(): string {
	const root = tempDir("buncargo-env-vars-");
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

it("prints the declared input in env, and none of the rest of the shell", () => {
	const { stdout, stderr, exitCode } = runCli(checkout(), ["env"], {
		env: { SOME_TOKEN: "exported", DECLARED: "from-shell" },
	});
	expect(stderr).toBe("");
	expect(exitCode).toBe(0);
	const { vars } = JSON.parse(stdout) as { vars: Record<string, string> };
	expect(vars.DECLARED).toBe("from-shell");
	expect(vars).not.toHaveProperty("SOME_TOKEN");
	expect(vars).not.toHaveProperty("PWD");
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
