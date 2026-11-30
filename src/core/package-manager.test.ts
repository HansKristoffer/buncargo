// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Fixture strings exercise .npmrc interpolation.
import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	detectPackageManager,
	findLockfile,
	matchesNodeVersion,
	parseNodeVersionOutput,
	parsePackageManagerField,
	parsePinnedNodeVersion,
	parsePnpmWorkspacePackages,
	readPinnedNodeVersion,
	readPnpmWorkspacePackages,
	requiredConfigVariables,
	unsetConfigVariables,
} from "./package-manager";
import { useTempHome } from "./test-env.testing";

const home = useTempHome();

function tempDir(prefix: string): string {
	return mkdtempSync(join(home(), `${prefix}-`));
}

describe("package manager detection", () => {
	it("detects package managers from lockfiles, pnpm-workspace.yaml, and packageManager", () => {
		const bunDir = tempDir("bun");
		writeFileSync(join(bunDir, "bun.lock"), "{}");
		expect(detectPackageManager(bunDir).name).toBe("bun");
		expect(detectPackageManager(bunDir).installCommand).toBe("bun install");
		expect(findLockfile(bunDir)?.name).toBe("bun.lock");

		const pnpmDir = tempDir("pnpm");
		writeFileSync(join(pnpmDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
		const pnpm = detectPackageManager(pnpmDir);
		expect(pnpm.name).toBe("pnpm");
		expect(pnpm.installCommand).toBe("pnpm install");
		expect(pnpm.frozenInstallDisplay).toBe("pnpm install --frozen-lockfile");
		expect(pnpm.frozenInstallArgs()).toEqual([
			"pnpm",
			"install",
			"--frozen-lockfile",
		]);
		expect(pnpm.addDevCommand("firebase-tools")).toBe(
			"pnpm add -D firebase-tools",
		);
		expect(pnpm.runScriptArgs("typecheck")).toEqual([
			"pnpm",
			"run",
			"typecheck",
		]);

		const pnpmWorkspaceOnly = tempDir("pnpm-ws");
		writeFileSync(
			join(pnpmWorkspaceOnly, "pnpm-workspace.yaml"),
			"packages:\n  - apps/*\n",
		);
		expect(detectPackageManager(pnpmWorkspaceOnly).name).toBe("pnpm");

		const manifestOnly = tempDir("manifest");
		writeFileSync(
			join(manifestOnly, "package.json"),
			JSON.stringify({ packageManager: "yarn@4.5.0" }),
		);
		expect(detectPackageManager(manifestOnly).name).toBe("yarn");

		const npmDir = tempDir("npm");
		writeFileSync(join(npmDir, "package-lock.json"), "{}");
		const npm = detectPackageManager(npmDir);
		expect(npm.name).toBe("npm");
		expect(npm.frozenInstallArgs()).toEqual(["npm", "ci"]);

		const emptyDir = tempDir("empty");
		expect(detectPackageManager(emptyDir).name).toBe("bun");
	});

	it("parses packageManager field values safely", () => {
		expect(parsePackageManagerField("pnpm@10.12.4")).toBe("pnpm");
		expect(parsePackageManagerField("bun@1.4.4")).toBe("bun");
		expect(parsePackageManagerField("unknown@1.0.0")).toBeUndefined();
		expect(parsePackageManagerField(undefined)).toBeUndefined();
	});
});

describe("pnpm-workspace.yaml parsing", () => {
	it("extracts positive glob patterns from YAML list and inline array forms", () => {
		expect(
			parsePnpmWorkspacePackages(`
# comment
packages:
  - "apps/*"
# column-zero comment inside packages list
  - 'libs/*' # inline comment
  - packages/*
  - "!**/test/**"
onlyBuiltDependencies:
  - esbuild
`),
		).toEqual(["apps/*", "libs/*", "packages/*"]);

		expect(
			parsePnpmWorkspacePackages(
				`packages: ["core", "../packages/*", "!ignored"]`,
			),
		).toEqual(["core", "../packages/*"]);

		expect(parsePnpmWorkspacePackages("other:\n  - foo\n")).toBeUndefined();

		const dir = tempDir("read-pnpm-ws");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "pnpm-workspace.yaml"),
			"packages:\n  - apps/*\n  - libs/*\n",
		);
		expect(readPnpmWorkspacePackages(dir)).toEqual(["apps/*", "libs/*"]);
	});
});

describe("Node version pinning", () => {
	it("parses .nvmrc and .node-version and compares semver prefixes", () => {
		expect(parsePinnedNodeVersion("v22.21.0\n")).toBe("22.21.0");
		expect(parsePinnedNodeVersion("# comment\n24\n")).toBe("24");
		expect(parsePinnedNodeVersion("lts/*\n")).toBeUndefined();

		expect(matchesNodeVersion("22.21.1", "22")).toBe(true);
		expect(matchesNodeVersion("22.21.1", "22.21")).toBe(true);
		expect(matchesNodeVersion("22.21.1", "22.21.1")).toBe(true);
		expect(matchesNodeVersion("24.5.0", "22")).toBe(false);
		expect(parseNodeVersionOutput("v22.14.0\n")).toBe("22.14.0");

		const dir = tempDir("nvmrc");
		writeFileSync(join(dir, ".nvmrc"), "v22\n");
		expect(readPinnedNodeVersion(dir)).toEqual({
			version: "22",
			source: ".nvmrc",
		});
	});
});

describe("config variables an install needs", () => {
	it("flags `${NAME}` without a fallback, outside comments and escapes", () => {
		const npmrc = [
			"@kanpla:registry=https://npm.pkg.github.com",
			"//npm.pkg.github.com/:_authToken=${GITHUB_PACKAGES_AUTH_TOKEN}",
			"//npm.fontawesome.com/:_authToken=${FONTAWESOME_NPM_AUTH_TOKEN}",
			"# //old.example/:_authToken=${COMMENTED_OUT}",
			"; ${ALSO_COMMENTED}",
			"//a.example/:_authToken=${OPTIONAL_TOKEN?}",
			"//b.example/:_authToken=${WITH_DEFAULT:-none}",
			"//c.example/:_authToken=${WITH_DEFAULT_TOO-none}",
			"literal=\\${NOT_A_REFERENCE}",
			"//d.example/:_authToken=${GITHUB_PACKAGES_AUTH_TOKEN}",
		].join("\n");

		expect(requiredConfigVariables(npmrc)).toEqual([
			"GITHUB_PACKAGES_AUTH_TOKEN",
			"FONTAWESOME_NPM_AUTH_TOKEN",
		]);
	});

	it("names the project's and the user's files whose variables are unset or empty", () => {
		const project = tempDir("npmrc-project");
		const user = tempDir("npmrc-user");
		writeFileSync(join(project, "pnpm-lock.yaml"), "");
		writeFileSync(
			join(project, ".npmrc"),
			"a=${SET_TOKEN}\nb=${EMPTY_TOKEN}\nc=${UNSET_TOKEN}\n",
		);
		writeFileSync(join(user, ".npmrc"), "d=${USER_TOKEN}\n");
		const manager = detectPackageManager(project);
		const env = { HOME: user, SET_TOKEN: "x", EMPTY_TOKEN: "" };

		expect(unsetConfigVariables(project, manager, env)).toEqual([
			{ file: join(project, ".npmrc"), names: ["EMPTY_TOKEN", "UNSET_TOKEN"] },
			{ file: join(user, ".npmrc"), names: ["USER_TOKEN"] },
		]);
		// npm's and pnpm's `userconfig` replaces `~/.npmrc`.
		const elsewhere = join(tempDir("userconfig"), "npmrc");
		writeFileSync(elsewhere, "");
		expect(
			unsetConfigVariables(project, manager, {
				...env,
				EMPTY_TOKEN: "y",
				UNSET_TOKEN: "z",
				npm_config_userconfig: elsewhere,
			}),
		).toEqual([]);
	});

	it("reads Yarn's `.yarnrc.yml` too, and nothing without config files", () => {
		const project = tempDir("yarnrc");
		writeFileSync(join(project, "yarn.lock"), "");
		writeFileSync(
			join(project, ".yarnrc.yml"),
			'npmAuthToken: "${YARN_TOKEN}"\n',
		);
		const yarn = detectPackageManager(project);
		const env = { HOME: tempDir("empty-home") };

		expect(unsetConfigVariables(project, yarn, env)).toEqual([
			{ file: join(project, ".yarnrc.yml"), names: ["YARN_TOKEN"] },
		]);
		expect(
			unsetConfigVariables(tempDir("bare"), detectPackageManager(project), env),
		).toEqual([]);
	});
});
