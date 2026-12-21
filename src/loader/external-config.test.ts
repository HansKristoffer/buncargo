import { afterEach, describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { spawnCli } from "../cli/cli.testing";
import { checkoutPresence } from "../core/checkout-presence";
import { cleanCheckoutTempDirs } from "../core/checkout-temp-dirs";
import { logsRoot } from "../core/process/app-logs";
import {
	lastCheckoutCommandAt,
	noteCheckoutCommand,
} from "../core/run-activity";
import {
	getExternalProjectStateDir,
	getExternalStateRoot,
	getProjectStateDir,
	getUserConfigsDir,
	isPathInside,
	isUnderExternalStateDir,
	usesExternalProjectState,
} from "../core/state-paths";
import { useTempDirs, useTempHome } from "../core/test-env.testing";
import { internalsOf } from "../environment";
import { clearDevEnvCache, loadDevEnv, resolveConfigLocation } from ".";

const tempDir = useTempDirs();
const home = useTempHome();
const BUNCARGO_SRC = join(import.meta.dir, "..", "index.ts");

function makeGitCheckout(
	baseDir: string,
	name: string,
	remoteUrl = "git@github.com:Kanpla/kanpla.git",
): string {
	const dir = join(baseDir, name);
	mkdirSync(join(dir, ".git"), { recursive: true });
	writeFileSync(
		join(dir, ".git", "config"),
		`[remote "origin"]\n\turl = ${remoteUrl}\n`,
	);
	return realpathSync(dir);
}

function writeConfig(
	path: string,
	projectPrefix: string,
	mode: "object" | "define-factory" | "raw-factory" = "object",
): void {
	mkdirSync(dirname(path), { recursive: true });
	if (mode === "object") {
		writeFileSync(
			path,
			`import { defineDevConfig } from ${JSON.stringify(BUNCARGO_SRC)};
export default defineDevConfig({
	projectPrefix: ${JSON.stringify(projectPrefix)},
	services: { postgres: { port: 5432 } },
	apps: { web: { port: 3000, devCommand: "echo web" } },
});
`,
		);
		return;
	}
	if (mode === "define-factory") {
		writeFileSync(
			path,
			`import { defineDevConfig } from ${JSON.stringify(BUNCARGO_SRC)};
export default defineDevConfig((ctx) => ({
	projectPrefix: ${JSON.stringify(projectPrefix)},
	services: { postgres: { port: 5432 } },
	apps: { web: { port: 3000, devCommand: "echo web" } },
	profiles:{login:{}},
 env: () => ({
		FACTORY_ROOT: ctx.root,
		FACTORY_PROFILE: ctx.profile ?? "none",
		FACTORY_CONFIG_DIR: ctx.configDir,
	}),
}));
`,
		);
		return;
	}
	writeFileSync(
		path,
		`import { defineDevConfig } from ${JSON.stringify(BUNCARGO_SRC)};
export default (ctx: { root: string; configDir: string }) =>
	defineDevConfig({
		projectPrefix: ${JSON.stringify(projectPrefix)},
		services: { postgres: { port: 5432 } },
		apps: { web: { port: 3000, devCommand: "echo web" } },
		env: () => ({
			RAW_FACTORY_ROOT: ctx.root,
			RAW_FACTORY_CONFIG_DIR: ctx.configDir,
		}),
	});
`,
	);
}

afterEach(() => {
	clearDevEnvCache();
});

describe("external config discovery precedence", () => {
	it("orders --config > BUNCARGO_CONFIG > in-repo dev.config.ts > ~/.buncargo/configs/", async () => {
		const base = tempDir("buncargo-ext-prec-");
		const checkout = makeGitCheckout(base, "kanpla");
		const subDir = join(checkout, "apps", "web");
		mkdirSync(subDir, { recursive: true });

		const userConfig = join(
			getUserConfigsDir(home()),
			"github.com",
			"kanpla",
			"kanpla",
			"dev.config.ts",
		);
		const envConfig = join(base, "external-env", "dev.config.ts");
		const flagConfig = join(base, "external-flag", "dev.config.ts");
		writeConfig(userConfig, "from-user");
		writeConfig(envConfig, "from-env");
		writeConfig(flagConfig, "from-flag");

		// 3. Auto-matched user config when no in-repo config exists.
		const matchedUser = resolveConfigLocation(subDir);
		expect(matchedUser?.source).toBe("user-config");
		expect(matchedUser?.external).toBe(true);
		expect(matchedUser?.root).toBe(checkout);
		expect(matchedUser?.configPath).toBe(realpathSync(userConfig));

		// 2. In-repo dev.config.ts ALWAYS wins over ~/.buncargo/configs/.
		const inRepoConfig = join(checkout, "dev.config.ts");
		writeConfig(inRepoConfig, "from-repo");
		const matchedRepo = resolveConfigLocation(subDir);
		expect(matchedRepo?.source).toBe("in-repo");
		expect(matchedRepo?.external).toBe(false);
		expect(matchedRepo?.root).toBe(checkout);
		expect(matchedRepo?.configPath).toBe(realpathSync(inRepoConfig));

		// 1b. BUNCARGO_CONFIG beats in-repo dev.config.ts.
		const matchedEnv = resolveConfigLocation(subDir, {
			env: { ...process.env, BUNCARGO_CONFIG: envConfig },
		});
		expect(matchedEnv?.source).toBe("explicit");
		expect(matchedEnv?.external).toBe(true);
		expect(matchedEnv?.root).toBe(checkout);
		expect(matchedEnv?.configPath).toBe(realpathSync(envConfig));

		// 1a. Explicit configPath (--config) beats BUNCARGO_CONFIG.
		const matchedFlag = resolveConfigLocation(subDir, {
			configPath: flagConfig,
			env: { ...process.env, BUNCARGO_CONFIG: envConfig },
		});
		expect(matchedFlag?.source).toBe("explicit");
		expect(matchedFlag?.external).toBe(true);
		expect(matchedFlag?.root).toBe(checkout);
		expect(matchedFlag?.configPath).toBe(realpathSync(flagConfig));
	});

	it("fails clearly when --config or BUNCARGO_CONFIG points to a missing file", () => {
		const base = tempDir("buncargo-ext-missing-");
		const missing = join(base, "does-not-exist.ts");

		expect(() => resolveConfigLocation(base, { configPath: missing })).toThrow(
			`Config file not found (--config): ${missing}`,
		);
		expect(() =>
			resolveConfigLocation(base, {
				env: { ...process.env, BUNCARGO_CONFIG: missing },
			}),
		).toThrow(`Config file not found (BUNCARGO_CONFIG): ${missing}`);
	});
});

describe("factory configs and external state isolation", () => {
	it("passes { root, configDir } to defineDevConfig(factory) and raw factory exports", async () => {
		const base = tempDir("buncargo-ext-factory-");
		const checkout = makeGitCheckout(base, "kanpla");
		const subDir = join(checkout, "packages", "app");
		mkdirSync(subDir, { recursive: true });

		const defineFactoryPath = join(base, "cfg-a", "dev.config.ts");
		writeConfig(defineFactoryPath, "kanpla-a", "define-factory");

		const envA = await loadDevEnv({
			cwd: subDir,
			configPath: defineFactoryPath,
			fresh: true,
		});
		const varsA: Record<string, string> = envA.buildEnvVars();
		expect(envA.root).toBe(checkout);
		expect(varsA.FACTORY_ROOT).toBe(checkout);
		expect(varsA.FACTORY_PROFILE).toBe("none");
		const login = await loadDevEnv({
			cwd: subDir,
			configPath: defineFactoryPath,
			profile: "login",
		});
		const loginVars: Record<string, string> = login.buildEnvVars();
		expect(loginVars.FACTORY_PROFILE).toBe("login");
		expect(varsA.FACTORY_CONFIG_DIR).toBe(
			realpathSync(dirname(defineFactoryPath)),
		);

		const rawFactoryPath = join(base, "cfg-b", "dev.config.ts");
		writeConfig(rawFactoryPath, "kanpla-b", "raw-factory");

		const envB = await loadDevEnv({
			cwd: subDir,
			configPath: rawFactoryPath,
			fresh: true,
		});
		const varsB: Record<string, string> = envB.buildEnvVars();
		expect(envB.root).toBe(checkout);
		expect(varsB.RAW_FACTORY_ROOT).toBe(checkout);
		expect(varsB.RAW_FACTORY_CONFIG_DIR).toBe(
			realpathSync(dirname(rawFactoryPath)),
		);
	});

	it("keeps compose files and per-checkout state under ~/.buncargo/external/<hash>/ with zero files in root", async () => {
		const base = tempDir("buncargo-ext-state-");
		const checkout = makeGitCheckout(base, "kanpla");
		const externalConfig = join(
			getUserConfigsDir(home()),
			"github.com",
			"kanpla",
			"kanpla",
			"dev.config.ts",
		);
		writeConfig(externalConfig, "kanpla-ext", "define-factory");

		const env = await loadDevEnv({ cwd: checkout, fresh: true });
		const expectedExternalDir = getExternalProjectStateDir(checkout, home());

		expect(usesExternalProjectState(checkout)).toBe(true);
		expect(getProjectStateDir(checkout)).toBe(expectedExternalDir);
		expect(logsRoot(checkout)).toBe(join(expectedExternalDir, "logs"));

		const composeArg = internalsOf(env).ensureComposeFile();
		expect(composeArg).toBe(
			join(expectedExternalDir, "docker-compose.generated.yml"),
		);
		expect(existsSync(composeArg)).toBe(true);

		const ciEnv = env.withSuffix("ci-1");
		const ciCompose = internalsOf(ciEnv).ensureComposeFile();
		expect(ciCompose).toBe(
			join(expectedExternalDir, "docker-compose.ci-1.generated.yml"),
		);
		expect(existsSync(ciCompose)).toBe(true);

		noteCheckoutCommand(checkout);
		expect(lastCheckoutCommandAt(checkout)).toBeDefined();

		// Zero files or directories added inside the target checkout (only .git exists).
		expect(readdirSync(checkout)).toEqual([".git"]);
		expect(existsSync(join(checkout, ".buncargo"))).toBe(false);
	});

	it("keeps external state dir consistent across subsequent CLI invocations without --config", async () => {
		const base = tempDir("buncargo-ext-cli-");
		const checkout = makeGitCheckout(base, "kanpla");
		const externalConfig = join(base, "outside", "kanpla.config.ts");
		writeConfig(externalConfig, "kanpla-cli", "define-factory");

		const runWithFlag = await spawnCli(
			checkout,
			["env", "--config", externalConfig, "--get", "FACTORY_ROOT"],
			{ env: { HOME: home(), BUNCARGO_HOSTS: "0" } },
		);
		expect(runWithFlag.exitCode).toBe(0);
		expect(runWithFlag.stdout.trim()).toBe(checkout);

		const runWithLeadingFlag = await spawnCli(
			checkout,
			["--config", externalConfig, "env", "--get", "FACTORY_CONFIG_DIR"],
			{ env: { HOME: home(), BUNCARGO_HOSTS: "0" } },
		);
		expect(runWithLeadingFlag.exitCode).toBe(0);
		expect(runWithLeadingFlag.stdout.trim()).toBe(
			realpathSync(dirname(externalConfig)),
		);

		const runWithEnv = await spawnCli(
			checkout,
			["env", "--get", "FACTORY_ROOT"],
			{
				env: {
					HOME: home(),
					BUNCARGO_HOSTS: "0",
					BUNCARGO_CONFIG: externalConfig,
				},
			},
		);
		expect(runWithEnv.exitCode).toBe(0);
		expect(runWithEnv.stdout.trim()).toBe(checkout);

		const runMissing = await spawnCli(
			checkout,
			["env", "--config", join(base, "missing.ts")],
			{ env: { HOME: home(), BUNCARGO_HOSTS: "0" } },
		);
		expect(runMissing.exitCode).toBe(1);
		expect(runMissing.stderr).toContain("Config file not found (--config)");

		// Once external state dir exists on disk, commands without --config resolve the same external dir.
		const expectedExternalDir = getExternalProjectStateDir(checkout, home());
		mkdirSync(expectedExternalDir, { recursive: true });
		clearDevEnvCache();
		expect(getProjectStateDir(checkout)).toBe(expectedExternalDir);

		// Target checkout stays completely untouched.
		expect(readdirSync(checkout)).toEqual([".git"]);
	});

	it("handles symlinked parent dirs in isPathInside, isolates unrelated checkouts under BUNCARGO_CONFIG, and cleans external state dirs in gc", async () => {
		const base = tempDir("buncargo-ext-edge-");
		const realParent = join(base, "real-home");
		const linkParent = join(base, "link-home");
		mkdirSync(join(realParent, ".buncargo", "external"), { recursive: true });
		symlinkSync(realParent, linkParent, "dir");

		// Not-yet-written file beneath a symlinked HOME matches isUnderExternalStateDir.
		const futureFile = join(
			linkParent,
			".buncargo",
			"external",
			"abc123",
			"firebase",
			"firebase.buncargo.json",
		);
		expect(isUnderExternalStateDir(futureFile, linkParent)).toBe(true);
		expect(isPathInside(realParent, join(realParent, "..valid-name"))).toBe(
			true,
		);
		expect(isPathInside(realParent, join(base, "outside"))).toBe(false);

		// BUNCARGO_CONFIG set for one checkout must not misclassify an unrelated
		// checkout that has its own in-repo dev.config.ts.
		const otherRepo = makeGitCheckout(base, "other-repo");
		writeConfig(join(otherRepo, "dev.config.ts"), "other");
		const extConfig = join(base, "ext.config.ts");
		writeConfig(extConfig, "ext");
		expect(
			usesExternalProjectState(otherRepo, {
				...process.env,
				HOME: home(),
				BUNCARGO_CONFIG: extConfig,
			}),
		).toBe(false);

		// External state dir gets an owner marker when compose is written and is
		// removed by cleanCheckoutTempDirs once the checkout is deleted.
		const doomed = makeGitCheckout(base, "doomed");
		const env = await loadDevEnv({
			cwd: doomed,
			configPath: extConfig,
			fresh: true,
		});
		const composeFile = internalsOf(env).ensureComposeFile();
		const externalDir = getExternalProjectStateDir(doomed, home());
		expect(existsSync(composeFile)).toBe(true);
		expect(existsSync(join(externalDir, ".buncargo-owner.json"))).toBe(true);

		rmSync(doomed, { recursive: true, force: true });
		const cleaned = await cleanCheckoutTempDirs({
			dryRun: false,
			tempParents: [getExternalStateRoot(home())],
			checkoutPresence,
			liveRoot: async () => () => false,
			probes: { isAlive: () => false, listening: async () => false },
		});
		expect(
			cleaned.some((item) => item.path === externalDir && item.removed),
		).toBe(true);
		expect(existsSync(externalDir)).toBe(false);
	});
});
