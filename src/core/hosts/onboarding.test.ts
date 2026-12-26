import { afterEach, describe, expect, it } from "bun:test";
import { claimFirstRunPrompt, resetFirstRunPrompt } from "../prompt";
import { useTempHome } from "../test-env.testing";
import {
	doctorFixHosts,
	type HostsInstallDeps,
	hostsDecline,
	hostsServiceFix,
	installHosts,
	promptFirstRun,
	repairStaleService,
	setupNeedsConsent,
	uninstallHosts,
} from "./onboarding";

const REASON =
	"Named-hosts service runs buncargo 15.1.0 (protocol 1), older than this buncargo needs (protocol 2). Run `buncargo hosts install` to update it.";

describe("repairStaleService", () => {
	// The stale daemon is still serving, so this path must never fail the run.
	it("carries the reason as a note when there is no TTY to prompt on", async () => {
		let reinstalls = 0;
		const result = await repairStaleService(REASON, {
			reinstall: async () => {
				reinstalls += 1;
				return [];
			},
			caPath: () => "/ca.pem",
		});
		expect(result).toEqual({ ok: true, caPath: "/ca.pem", notes: [REASON] });
		expect(reinstalls).toBe(0);
	});

	it("reinstalls when the prompt is accepted and drops the reason", async () => {
		const prompted: string[] = [];
		let reinstalls = 0;
		const result = await repairStaleService(REASON, {
			prompt: async (reason) => {
				prompted.push(reason);
				return "update";
			},
			reinstall: async () => {
				reinstalls += 1;
				return [];
			},
			caPath: () => "/ca.pem",
		});
		expect(prompted).toEqual([REASON]);
		expect(reinstalls).toBe(1);
		expect(result).toEqual({ ok: true, caPath: "/ca.pem", notes: [] });
	});

	it("keeps the note and skips the password prompt when declined", async () => {
		let reinstalls = 0;
		const result = await repairStaleService(REASON, {
			prompt: async () => "skip",
			reinstall: async () => {
				reinstalls += 1;
				return [];
			},
			caPath: () => "/ca.pem",
		});
		expect(reinstalls).toBe(0);
		expect(result.ok).toBe(true);
		expect(result.ok && result.notes).toEqual([REASON]);
	});

	it("carries what the reinstall kept as its note", async () => {
		const kept = "Kept the named-hosts service from buncargo 16.1.0";
		const result = await repairStaleService(REASON, {
			prompt: async () => "update",
			reinstall: async () => [kept],
			caPath: () => "/ca.pem",
		});
		expect(result).toEqual({ ok: true, caPath: "/ca.pem", notes: [kept] });
	});

	it("reports the failure and stays usable when the reinstall fails", async () => {
		const result = await repairStaleService(REASON, {
			prompt: async () => "update",
			reinstall: async () => {
				throw new Error("sudo: a password is required");
			},
			caPath: () => "/ca.pem",
		});
		expect(result.ok).toBe(true);
		expect(result.ok && result.notes).toEqual(["sudo: a password is required"]);
	});
});

describe("promptFirstRun", () => {
	afterEach(resetFirstRunPrompt);

	// One first-run question per run: the menu bar offer comes next in `dev`.
	it("takes the run's first-run prompt slot when it asks", async () => {
		expect(await promptFirstRun(async () => "decline")).toBe("decline");
		expect(claimFirstRunPrompt()).toBe(false);
	});

	it("skips without asking when another prompt already took the slot", async () => {
		claimFirstRunPrompt();
		let asked = false;
		const choice = await promptFirstRun(async () => {
			asked = true;
			return "setup";
		});
		expect(choice).toBe("skip");
		expect(asked).toBe(false);
	});
});

describe("setupNeedsConsent", () => {
	it("asks on a machine buncargo never installed on", () => {
		expect(
			setupNeedsConsent({ serviceInstalled: false, everInstalled: false }),
		).toBe(true);
	});

	it("repairs a service buncargo installed before without asking", () => {
		expect(
			setupNeedsConsent({ serviceInstalled: false, everInstalled: true }),
		).toBe(false);
		expect(
			setupNeedsConsent({ serviceInstalled: true, everInstalled: true }),
		).toBe(false);
	});
});

describe("hostsServiceFix", () => {
	it("reinstalls a stale service from a terminal", () => {
		expect(
			hostsServiceFix({
				installed: true,
				stale: REASON,
				wedged: false,
				interactive: true,
			}),
		).toEqual({
			action: "install",
			note: "Reinstalled the named-hosts service after a stale install",
		});
	});

	// As a note, the stale reason would read as both fixed and broken.
	it("reports a stale service it cannot reinstall without a terminal as an issue", () => {
		const fix = hostsServiceFix({
			installed: true,
			stale: REASON,
			wedged: false,
			interactive: false,
		});
		expect(fix.action).toBe("needs-terminal");
		expect(fix.action === "needs-terminal" && fix.issue).toContain(
			"needs your password: run `buncargo hosts install`",
		);
	});

	it("leaves a current, serving service alone", () => {
		expect(
			hostsServiceFix({
				installed: true,
				stale: undefined,
				wedged: false,
				interactive: false,
			}),
		).toEqual({ action: "none" });
	});
});

describe("doctorFixHosts", () => {
	useTempHome();

	it("leaves a machine that declined named hosts alone", async () => {
		hostsDecline.persist();
		expect(await doctorFixHosts()).toEqual({
			fixed: [],
			issues: [],
		});
	});
});

describe("uninstallHosts", () => {
	// Without the decline written, the next run sets everything up again.
	it.each([true, false])(
		"finishes and reports what failed (CA still trusted: %p)",
		async (caTrusted) => {
			const steps: string[] = [];
			const warnings = await uninstallHosts({
				removeService: () => {
					steps.push("service");
					return ["bundle left"];
				},
				removeTrust: () => {
					steps.push("trust");
					throw new Error("mkcert failed");
				},
				caTrusted: () => caTrusted,
				cleanHostsFile: () => {
					throw new Error("sudo: a terminal is required to read the password");
				},
				clearRoutes: async () => {
					steps.push("routes");
				},
				removeCertNames: () => steps.push("cert names"),
				persistDecline: () => steps.push("decline"),
			});
			expect(steps).toEqual([
				"service",
				"trust",
				"routes",
				"cert names",
				"decline",
			]);
			expect(warnings).toEqual([
				"bundle left",
				...(caTrusted ? [expect.stringContaining("mkcert failed")] : []),
				expect.stringMatching(/\/etc\/hosts.*buncargo hosts uninstall/),
			]);
		},
	);
});

describe("installHosts", () => {
	/** Every step recorded, the service already installed and current. */
	function machine(overrides: Partial<HostsInstallDeps> = {}) {
		const steps: string[] = [];
		const deps: HostsInstallDeps = {
			clearDecline: () => steps.push("clear decline"),
			ensureMkcert: async () => {
				steps.push("mkcert");
				return "/bin/mkcert";
			},
			installTrust: (mkcert) => steps.push(`trust ${mkcert}`),
			mintCertificate: async () => {
				steps.push("certificate");
			},
			serviceCurrent: () => true,
			installService: ({ force }) => {
				steps.push(`service force=${force}`);
				return {};
			},
			waitForDaemon: async () => {
				steps.push("daemon");
				return { ok: true };
			},
			...overrides,
		};
		return { steps, deps };
	}

	it("trusts and mints before it replaces the service, and passes --force through", async () => {
		const { steps, deps } = machine();
		await installHosts(deps, { reinstallService: true, force: true });
		expect(steps).toEqual([
			"clear decline",
			"mkcert",
			"trust /bin/mkcert",
			"certificate",
			"service force=true",
			"daemon",
		]);
	});

	it("leaves a current service alone unless asked to reinstall it", async () => {
		const { steps, deps } = machine();
		await installHosts(deps, {});
		expect(steps).toEqual([
			"clear decline",
			"mkcert",
			"trust /bin/mkcert",
			"certificate",
			"daemon",
		]);
	});

	it("returns why it kept a newer service, and fails when the daemon does not start", async () => {
		const kept = machine({
			installService: () => ({ kept: "A newer buncargo installed it" }),
		});
		expect(await installHosts(kept.deps, { reinstallService: true })).toEqual([
			"A newer buncargo installed it",
		]);

		const down = machine({
			waitForDaemon: async () => ({ ok: false, message: "port 443 is taken" }),
		});
		await expect(installHosts(down.deps, {})).rejects.toThrow(
			"port 443 is taken",
		);
	});
});
