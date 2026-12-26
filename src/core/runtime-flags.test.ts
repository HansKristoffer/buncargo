import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	cliName,
	cloudflaredPathOverride,
	cloudflaredVersion,
	connectTokens,
	exposeTunnelStaggerMs,
	hostsMode,
	infisicalUniversalAuthFile,
	interpolateCliName,
	isCI,
	mkcertPathOverride,
	mkcertVersion,
	portModeOverride,
	portOffsetOverride,
	quickTunnelMaxAttempts,
	quickTunnelRetryBaseMs,
	quickTunnelUrlTimeoutMs,
	shouldSyncHostsFile,
	typecheckConcurrencyOverride,
	watchdogParent,
} from "./runtime-flags";
import { useTempDirs, withEnv } from "./test-env.testing";

const tempDir = useTempDirs();

describe("Connection credentials", () => {
	it("parses multiple tokens and deduplicates", () => {
		const token = `bc_share_${"a".repeat(64)}`;
		expect(
			connectTokens({ BUNCARGO_CONNECT_TOKENS: ` ${token},,${token} ` }),
		).toEqual([token]);
		expect(connectTokens({})).toEqual([]);
		expect(() =>
			connectTokens({ BUNCARGO_CONNECT_TOKENS: "not-a-token" }),
		).toThrow("comma-separated");
	});
});

describe("isCI", () => {
	it("detects the supported providers", () => {
		expect(isCI({ CI: "true" })).toBe(true);
		expect(isCI({ CI: "1" })).toBe(true);
		expect(isCI({ GITHUB_ACTIONS: "true" })).toBe(true);
		expect(isCI({ GITLAB_CI: "true" })).toBe(true);
		expect(isCI({ CIRCLECI: "true" })).toBe(true);
		expect(isCI({ JENKINS_URL: "http://jenkins.example.com" })).toBe(true);
	});

	it("is false outside CI", () => {
		expect(isCI({})).toBe(false);
		expect(isCI({ CI: "false" })).toBe(false);
		expect(isCI({ CI: "" })).toBe(false);
	});
});

describe("portOffsetOverride", () => {
	it("reads BUNCARGO_PORT_OFFSET", () => {
		expect(portOffsetOverride({ BUNCARGO_PORT_OFFSET: "400" })).toBe(400);
		expect(portOffsetOverride({})).toBeUndefined();
	});

	it("rejects invalid values", () => {
		expect(() => portOffsetOverride({ BUNCARGO_PORT_OFFSET: "nope" })).toThrow(
			/BUNCARGO_PORT_OFFSET/,
		);
		expect(() => portOffsetOverride({ BUNCARGO_PORT_OFFSET: "20000" })).toThrow(
			/BUNCARGO_PORT_OFFSET/,
		);
	});
});

describe("portModeOverride", () => {
	it("reads offset or slab from BUNCARGO_PORT_MODE", () => {
		expect(portModeOverride({})).toBeUndefined();
		expect(portModeOverride({ BUNCARGO_PORT_MODE: "offset" })).toBe("offset");
		expect(portModeOverride({ BUNCARGO_PORT_MODE: " slab " })).toBe("slab");
	});

	it("rejects unknown values", () => {
		expect(() => portModeOverride({ BUNCARGO_PORT_MODE: "dense" })).toThrow(
			/BUNCARGO_PORT_MODE/,
		);
	});
});

describe("cliName", () => {
	it("defaults to buncargo and trims BUNCARGO_CLI_NAME", () => {
		expect(cliName({})).toBe("buncargo");
		expect(cliName({ BUNCARGO_CLI_NAME: "   " })).toBe("buncargo");
		expect(cliName({ BUNCARGO_CLI_NAME: " kanpla-buncargo " })).toBe(
			"kanpla-buncargo",
		);
	});

	it("names the wrapper in commands, leaving paths and URLs alone", () => {
		const text =
			"Run `bunx buncargo dev --down` or `buncargo secrets ls` (see ~/.buncargo/runs.json and https://github.com/HansKristoffer/buncargo)";
		expect(
			withEnv({ BUNCARGO_CLI_NAME: "acme-dev" }, () =>
				interpolateCliName(text),
			),
		).toBe(
			"Run `acme-dev dev --down` or `acme-dev secrets ls` (see ~/.buncargo/runs.json and https://github.com/HansKristoffer/buncargo)",
		);
	});
});

describe("hostsMode", () => {
	it("serves loopback named hosts unless told otherwise", () => {
		expect(hostsMode({})).toBe("loopback");
		expect(hostsMode({ BUNCARGO_HOSTS: "1" })).toBe("loopback");
	});

	// Which variables say CI is isCI's to test; one that is not `CI` shows
	// hostsMode asks it rather than reading `CI` alone.
	it("is off with BUNCARGO_HOSTS=0 and in CI, also in a provider that does not set CI", () => {
		expect(hostsMode({ BUNCARGO_HOSTS: "0" })).toBe("off");
		expect(hostsMode({ CI: "1" })).toBe("off");
		expect(hostsMode({ GITLAB_CI: "true" })).toBe("off");
	});

	it("serves through Tailscale with BUNCARGO_HOSTS=tailscale, outside CI", () => {
		expect(hostsMode({ BUNCARGO_HOSTS: "tailscale" })).toBe("tailscale");
		expect(hostsMode({ BUNCARGO_HOSTS: " tailscale " })).toBe("tailscale");
		expect(hostsMode({ BUNCARGO_HOSTS: "tailscale", CI: "1" })).toBe("off");
	});
});

describe("shouldSyncHostsFile", () => {
	it("is on unless BUNCARGO_SYNC_HOSTS=0", () => {
		expect(shouldSyncHostsFile({})).toBe(true);
		expect(shouldSyncHostsFile({ BUNCARGO_SYNC_HOSTS: "0" })).toBe(false);
	});
});

describe("tool binary overrides", () => {
	it("returns the override when it exists", () => {
		const dir = tempDir("buncargo-flags-");
		const bin = join(dir, "tool");
		writeFileSync(bin, "");

		expect(mkcertPathOverride({ BUNCARGO_MKCERT_PATH: bin })).toBe(bin);
		expect(cloudflaredPathOverride({ BUNCARGO_CLOUDFLARED_PATH: bin })).toBe(
			bin,
		);
	});

	it("throws when the override points nowhere", () => {
		expect(() =>
			mkcertPathOverride({ BUNCARGO_MKCERT_PATH: "/nope/mkcert" }),
		).toThrow(/BUNCARGO_MKCERT_PATH/);
		expect(() =>
			cloudflaredPathOverride({ BUNCARGO_CLOUDFLARED_PATH: "/nope/cf" }),
		).toThrow(/BUNCARGO_CLOUDFLARED_PATH/);
	});

	it("is undefined when unset", () => {
		expect(mkcertPathOverride({})).toBeUndefined();
		expect(cloudflaredPathOverride({})).toBeUndefined();
	});
});

describe("tool versions", () => {
	// The default is the one docs/reference.md names.
	it("default to the documented release and take an override", () => {
		expect(mkcertVersion({})).toBe("v1.4.4");
		expect(mkcertVersion({ BUNCARGO_MKCERT_VERSION: "v1.5.0" })).toBe("v1.5.0");
		expect(cloudflaredVersion({ CLOUDFLARED_VERSION: "latest" })).toBe(
			"latest",
		);
	});
});

describe("tunnel timings", () => {
	// The defaults are the ones docs/reference.md names.
	it("default to the documented values and parse an override", () => {
		expect(exposeTunnelStaggerMs({})).toBe(900);
		expect(
			exposeTunnelStaggerMs({ BUNCARGO_EXPOSE_TUNNEL_STAGGER_MS: "0" }),
		).toBe(0);
		expect(quickTunnelMaxAttempts({})).toBe(5);
		expect(
			quickTunnelMaxAttempts({ BUNCARGO_QUICK_TUNNEL_MAX_ATTEMPTS: "0" }),
		).toBe(5);
		expect(
			quickTunnelMaxAttempts({ BUNCARGO_QUICK_TUNNEL_MAX_ATTEMPTS: "2" }),
		).toBe(2);
		expect(quickTunnelRetryBaseMs({})).toBe(2000);
		expect(
			quickTunnelRetryBaseMs({ BUNCARGO_QUICK_TUNNEL_RETRY_BASE_MS: "500" }),
		).toBe(500);
		expect(quickTunnelUrlTimeoutMs({})).toBe(30_000);
		expect(
			quickTunnelUrlTimeoutMs({ BUNCARGO_QUICK_TUNNEL_TIMEOUT_MS: "5000" }),
		).toBe(5000);
		expect(
			quickTunnelUrlTimeoutMs({ BUNCARGO_QUICK_TUNNEL_TIMEOUT_MS: "0" }),
		).toBe(0);
	});
});

describe("typecheckConcurrencyOverride", () => {
	it("reads a positive integer", () => {
		expect(typecheckConcurrencyOverride({})).toBeUndefined();
		expect(
			typecheckConcurrencyOverride({ BUNCARGO_TYPECHECK_CONCURRENCY: "3" }),
		).toBe(3);
	});

	it("rejects invalid values", () => {
		expect(() =>
			typecheckConcurrencyOverride({ BUNCARGO_TYPECHECK_CONCURRENCY: "0" }),
		).toThrow(/BUNCARGO_TYPECHECK_CONCURRENCY/);
		expect(() =>
			typecheckConcurrencyOverride({ BUNCARGO_TYPECHECK_CONCURRENCY: "nope" }),
		).toThrow(/BUNCARGO_TYPECHECK_CONCURRENCY/);
	});
});

describe("infisicalUniversalAuthFile", () => {
	it("is the override, else the identity file under the given home", () => {
		expect(infisicalUniversalAuthFile({}, "/home/dev")).toBe(
			"/home/dev/.infisical/universal-auth.json",
		);
		expect(
			infisicalUniversalAuthFile(
				{ INFISICAL_UNIVERSAL_AUTH_FILE: " /etc/id.json " },
				"/home/dev",
			),
		).toBe("/etc/id.json");
	});

	it("is unused while the environment names any client credential", () => {
		expect(
			infisicalUniversalAuthFile({ INFISICAL_CLIENT_ID: "id" }, "/home/dev"),
		).toBeUndefined();
		expect(
			infisicalUniversalAuthFile({ INFISICAL_CLIENT_SECRET: "s" }, "/home/dev"),
		).toBeUndefined();
	});
});

describe("watchdogParent", () => {
	it("reads the pid and the identity, which may itself hold colons", () => {
		expect(
			watchdogParent({ BUNCARGO_WATCHDOG_PARENT: "4242:linux:boot:123" }),
		).toEqual({ pid: 4242, identity: "linux:boot:123" });
		expect(watchdogParent({ BUNCARGO_WATCHDOG_PARENT: "4242:" })).toEqual({
			pid: 4242,
			identity: undefined,
		});
	});

	it("names no parent for an unset or unusable value", () => {
		expect(watchdogParent({})).toBeUndefined();
		expect(
			watchdogParent({ BUNCARGO_WATCHDOG_PARENT: "abc:x" }),
		).toBeUndefined();
		expect(watchdogParent({ BUNCARGO_WATCHDOG_PARENT: "1:x" })).toBeUndefined();
	});
});
