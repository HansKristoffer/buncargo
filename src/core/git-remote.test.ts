import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	findMatchingUserConfig,
	parseGitRemoteRepo,
	parseRemoteUrlFromGitConfig,
	readGitRemoteRepo,
} from "./git-remote";
import { useTempDirs } from "./test-env.testing";

const tempDir = useTempDirs();

describe("parseGitRemoteRepo", () => {
	it("normalizes HTTPS, SSH, SCP-like, and git:// remotes case-insensitively", () => {
		expect(parseGitRemoteRepo("https://github.com/Kanpla/Kanpla.git")).toEqual({
			host: "github.com",
			path: "kanpla/kanpla",
		});
		expect(
			parseGitRemoteRepo("https://user:token@GitHub.com/Kanpla/kanpla/"),
		).toEqual({
			host: "github.com",
			path: "kanpla/kanpla",
		});
		expect(parseGitRemoteRepo("git@github.com:Kanpla/kanpla.git")).toEqual({
			host: "github.com",
			path: "kanpla/kanpla",
		});
		expect(
			parseGitRemoteRepo("ssh://git@github.com:22/Kanpla/kanpla.git"),
		).toEqual({
			host: "github.com",
			path: "kanpla/kanpla",
		});
		expect(
			parseGitRemoteRepo("git://gitlab.example.com/Group/Sub/App.git"),
		).toEqual({
			host: "gitlab.example.com",
			path: "group/sub/app",
		});
	});

	it("rejects malformed or path-traversal remotes", () => {
		expect(parseGitRemoteRepo("")).toBeUndefined();
		expect(parseGitRemoteRepo("not-a-remote")).toBeUndefined();
		expect(parseGitRemoteRepo("git@github.com:../etc/passwd")).toBeUndefined();
		expect(parseGitRemoteRepo("https://github.com/onlyone")).toBeUndefined();
	});
});

describe("parseRemoteUrlFromGitConfig", () => {
	it("prefers origin over earlier remotes and ignores comments", () => {
		const config = [
			"# sample git config",
			'[remote "upstream"]',
			"\turl = git@github.com:Upstream/repo.git",
			'[remote "origin"]',
			"\turl = https://github.com/Kanpla/kanpla.git",
		].join("\n");
		expect(parseRemoteUrlFromGitConfig(config)).toBe(
			"https://github.com/Kanpla/kanpla.git",
		);
	});

	it("falls back to the first named remote when origin is absent", () => {
		const config = [
			'[remote "upstream"]',
			'\turl = "git@github.com:Kanpla/kanpla.git"',
		].join("\n");
		expect(parseRemoteUrlFromGitConfig(config)).toBe(
			"git@github.com:Kanpla/kanpla.git",
		);
	});
});

describe("readGitRemoteRepo & findMatchingUserConfig", () => {
	it("reads the remote from both a main repo and a linked worktree", () => {
		const base = tempDir("buncargo-git-remote-");
		const mainRepo = join(base, "main");
		const worktree = join(base, "wt-feature");
		const wtGitDir = join(mainRepo, ".git", "worktrees", "wt-feature");

		mkdirSync(wtGitDir, { recursive: true });
		mkdirSync(worktree, { recursive: true });
		writeFileSync(
			join(mainRepo, ".git", "config"),
			'[remote "origin"]\n\turl = git@github.com:Kanpla/kanpla.git\n',
		);
		writeFileSync(join(wtGitDir, "commondir"), "../..\n");
		writeFileSync(join(worktree, ".git"), `gitdir: ${wtGitDir}\n`);

		expect(readGitRemoteRepo(mainRepo)).toEqual({
			host: "github.com",
			path: "kanpla/kanpla",
		});
		expect(readGitRemoteRepo(worktree)).toEqual({
			host: "github.com",
			path: "kanpla/kanpla",
		});
	});

	it("matches host-qualified configs before owner/repo configs, case-insensitively", () => {
		const base = tempDir("buncargo-user-configs-");
		const repo = join(base, "repo");
		const configsDir = join(base, "configs");
		mkdirSync(join(repo, ".git"), { recursive: true });
		writeFileSync(
			join(repo, ".git", "config"),
			'[remote "origin"]\n\turl = git@github.com:Kanpla/Kanpla.git\n',
		);

		const shortFile = join(configsDir, "Kanpla", "kanpla.ts");
		mkdirSync(join(configsDir, "Kanpla"), { recursive: true });
		writeFileSync(shortFile, "export default {};\n");
		expect(findMatchingUserConfig(repo, configsDir)).toBe(shortFile);

		const shortDir = join(configsDir, "Kanpla", "kanpla", "dev.config.ts");
		mkdirSync(join(configsDir, "Kanpla", "kanpla"), { recursive: true });
		writeFileSync(shortDir, "export default {};\n");
		expect(findMatchingUserConfig(repo, configsDir)).toBe(shortDir);

		const hostFile = join(configsDir, "github.com", "Kanpla", "kanpla.ts");
		mkdirSync(join(configsDir, "github.com", "Kanpla"), { recursive: true });
		writeFileSync(hostFile, "export default {};\n");
		expect(findMatchingUserConfig(repo, configsDir)).toBe(hostFile);

		const hostDir = join(
			configsDir,
			"github.com",
			"Kanpla",
			"kanpla",
			"dev.config.ts",
		);
		mkdirSync(join(configsDir, "github.com", "Kanpla", "kanpla"), {
			recursive: true,
		});
		writeFileSync(hostDir, "export default {};\n");
		expect(findMatchingUserConfig(repo, configsDir)).toBe(hostDir);
	});

	it("handles uppercase URL keys, inline comments, NUL bytes, and ignores directories named dev.config.ts", () => {
		expect(
			parseRemoteUrlFromGitConfig(
				'[remote "origin"]\n\tURL = https://github.com/Kanpla/kanpla.git # comment\n',
			),
		).toBe("https://github.com/Kanpla/kanpla.git");
		expect(parseGitRemoteRepo("git@github.com:org/repo\0.git")).toBeUndefined();

		const base = tempDir("buncargo-user-configs-dir-");
		const repo = join(base, "repo");
		const configsDir = join(base, "configs");
		mkdirSync(join(repo, ".git"), { recursive: true });
		writeFileSync(
			join(repo, ".git", "config"),
			'[remote "origin"]\n\turl = git@github.com:Kanpla/kanpla.git\n',
		);
		// A directory named `dev.config.ts` must not match as a config file.
		mkdirSync(
			join(configsDir, "github.com", "kanpla", "kanpla", "dev.config.ts"),
			{ recursive: true },
		);
		expect(findMatchingUserConfig(repo, configsDir)).toBeUndefined();
	});
});
