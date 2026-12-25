import { rmSync } from "node:fs";
import { getErrorMessage, typedSwitch } from "hanzio";
import {
	askChoice,
	claimFirstRunPrompt,
	declineMarker,
	isInteractive,
} from "../prompt";
import { profileHostsMode } from "../runtime-flags";
import { getCertNamesPath } from "./cert-names";
import { machineMkcert, syncCertificateForRoutes } from "./certificates";
import {
	type DaemonStart,
	ensureHostsDaemonRunning,
	hostsDaemonProbe,
	isHostsDaemonHealthy,
	isHostsDaemonWedged,
	SERVICE_START_TIMEOUT_MS,
} from "./daemon-client";
import {
	cleanHostsFileAsRoot,
	DEFAULT_HOSTS_FILE,
	HOSTS_BLOCK_END,
	HOSTS_BLOCK_START,
} from "./hosts-file";
import {
	ensureMkcert,
	getCaPath,
	installTrust,
	isCaTrusted,
	uninstallTrust,
} from "./mkcert";
import { isHostsPlatformSupported } from "./plan";
import { systemPrivilegedRunner } from "./privileged";
import { HOSTS_HTTPS_PORT } from "./protocol";
import { clearHostRoutes } from "./registry";
import {
	describeStaleHostsService,
	installHostsService,
	isHostsServiceInstalled,
	machineServiceInstall,
	readHostsServiceManifest,
	uninstallHostsService,
} from "./service";
import { describePortSquatter } from "./squatter";

export type HostsEnableResult =
	| {
			ok: true;
			caPath?: string;
			/** Non-fatal conditions worth telling the user about. */
			notes?: string[];
	  }
	| {
			ok: false;
			/** Loopback named hosts are off here by choice, not by a failure. */
			disabled?: true;
			message: string;
	  };

/** Whether named hosts were declined on this machine. */
export const hostsDecline = declineMarker("hosts-declined");

type FirstRunChoice = "setup" | "skip" | "decline";

/**
 * The first-run setup question, unless another one was asked this run: that
 * is a skip, not a decline.
 */
export async function promptFirstRun(
	ask: () => Promise<FirstRunChoice>,
): Promise<FirstRunChoice> {
	if (!claimFirstRunPrompt()) return "skip";
	return ask();
}

async function askFirstRunSetup(): Promise<FirstRunChoice> {
	return askChoice(
		[
			"  buncargo needs one-time setup for named URLs (~10s, asks for your password)",
			"",
			"    • trust a local certificate authority (mkcert)",
			"    • run a loopback proxy on :443 so https://app.project.localhost works",
			"",
			"  Enter to set up  ·  s to skip this once  ·  n to use localhost:port from now on",
		],
		[
			{ key: "s", value: "skip" as const },
			{ key: "n", value: "decline" as const },
		],
		"setup",
	);
}

async function promptStaleService(reason: string): Promise<"update" | "skip"> {
	return askChoice(
		[
			`  ${reason}`,
			"",
			"  Updating it asks for your password (~10s). Until then the daemon keeps",
			"  running the older code, which can serve stale routes or certificates.",
			"",
			"  Enter to update  ·  s to skip this once",
		],
		[{ key: "s", value: "skip" as const }],
		"update",
	);
}

export interface StaleServiceRepairDeps {
	/** Undefined when there is no TTY to prompt on. */
	prompt?: (reason: string) => Promise<"update" | "skip">;
	/** Resolves to notes worth showing, such as a newer service it kept. */
	reinstall: () => Promise<string[]>;
	caPath: () => string | undefined;
}

/**
 * Repair a service that answers on :443 but runs the wrong code. It is still
 * serving, so this never fails the run; nor can it be silent, because only a
 * reinstall with `sudo` can update the daemon.
 */
export async function repairStaleService(
	staleService: string,
	deps: StaleServiceRepairDeps,
): Promise<HostsEnableResult> {
	const asIs: HostsEnableResult = {
		ok: true,
		caPath: deps.caPath(),
		notes: [staleService],
	};

	if (!deps.prompt) return asIs;
	if ((await deps.prompt(staleService)) === "skip") return asIs;

	try {
		const notes = await deps.reinstall();
		return { ok: true, caPath: deps.caPath(), notes };
	} catch (error) {
		return { ...asIs, notes: [getErrorMessage(error)] };
	}
}

/** What `hosts install` asks of {@link installHosts}. */
export interface HostsInstallOptions {
	/**
	 * Rewrite and reload the service even when one is installed: a broken one
	 * (wrong code, a wedged daemon) looks fine to `isHostsServiceInstalled()`.
	 */
	reinstallService?: boolean;
	/** Install over a newer service too (`hosts install --force`). */
	force?: boolean;
}

/** The steps of `hosts install`, injected so the order can be tested without root. */
export interface HostsInstallDeps {
	clearDecline: () => void;
	ensureMkcert: () => Promise<string>;
	installTrust: (mkcertPath: string) => void;
	mintCertificate: () => Promise<void>;
	/** Installed, and not stale. */
	serviceCurrent: () => boolean;
	installService: (options: { force: boolean | undefined }) => {
		kept?: string;
	};
	waitForDaemon: () => Promise<DaemonStart>;
}

/** Put named hosts on this machine; returns notes such as a newer service kept. */
export async function installHosts(
	deps: HostsInstallDeps,
	options: HostsInstallOptions,
): Promise<string[]> {
	deps.clearDecline();
	const mkcertPath = await deps.ensureMkcert();
	// Unconditionally: `hosts uninstall` removes the trust and keeps the CA
	// files, so an existing CA is not a trusted one.
	deps.installTrust(mkcertPath);

	// Mint before the service starts. The daemon cannot bind :443 without a
	// leaf, and it will not mint one itself.
	await deps.mintCertificate();

	const notes: string[] = [];
	if (options.reinstallService || !deps.serviceCurrent()) {
		const { kept } = deps.installService({ force: options.force });
		if (kept) notes.push(kept);
	}

	const ready = await deps.waitForDaemon();
	if (!ready.ok) throw new Error(ready.message);

	return notes;
}

export function runHostsInstall(
	options: HostsInstallOptions = {},
): Promise<string[]> {
	return installHosts(
		{
			clearDecline: hostsDecline.clear,
			ensureMkcert,
			installTrust,
			mintCertificate: async () => {
				await syncCertificateForRoutes(machineMkcert);
			},
			serviceCurrent: () =>
				isHostsServiceInstalled() && !describeStaleHostsService(),
			installService: ({ force }) =>
				installHostsService({ ...machineServiceInstall(), force }),
			waitForDaemon: () =>
				ensureHostsDaemonRunning(hostsDaemonProbe(), {
					timeoutMs: SERVICE_START_TIMEOUT_MS,
				}),
		},
		options,
	);
}

/** The steps of `hosts uninstall`, injected so the order can be tested without root. */
export interface HostsUninstallDeps {
	/** Returns what it could not remove. */
	removeService: () => string[];
	removeTrust: () => void;
	caTrusted: () => boolean;
	cleanHostsFile: () => void;
	clearRoutes: () => Promise<void>;
	removeCertNames: () => void;
	persistDecline: () => void;
}

/**
 * Take named hosts off this machine, returning what it could not do. Once the
 * service is gone a failure is a warning, not a throw: without the decline
 * written at the end, the next `buncargo dev` would set everything up again.
 */
export async function uninstallHosts(
	deps: HostsUninstallDeps,
): Promise<string[]> {
	const warnings = deps.removeService();

	try {
		deps.removeTrust();
	} catch (error) {
		// mkcert also fails when there is no CA left to remove.
		if (deps.caTrusted()) {
			warnings.push(
				`Could not remove the local CA from this machine's trust stores (${getErrorMessage(error)}). Run \`buncargo hosts uninstall\` again from a terminal.`,
			);
		}
	}

	try {
		deps.cleanHostsFile();
	} catch (error) {
		const message = `Could not remove buncargo's block from ${DEFAULT_HOSTS_FILE} (${getErrorMessage(error)}); its hostnames still point at 127.0.0.1. Run \`buncargo hosts uninstall\` again from a terminal, or delete the lines from \`${HOSTS_BLOCK_START}\` to \`${HOSTS_BLOCK_END}\` with \`sudo $EDITOR ${DEFAULT_HOSTS_FILE}\`.`;
		warnings.push(message);
	}

	await deps.clearRoutes();
	deps.removeCertNames();
	deps.persistDecline();

	return warnings;
}

export function runHostsUninstall(): Promise<string[]> {
	const runner = systemPrivilegedRunner();
	return uninstallHosts({
		removeService: () => uninstallHostsService(runner),
		removeTrust: uninstallTrust,
		caTrusted: isCaTrusted,
		cleanHostsFile: () => cleanHostsFileAsRoot(runner, DEFAULT_HOSTS_FILE),
		clearRoutes: clearHostRoutes,
		removeCertNames: () => {
			try {
				rmSync(getCertNamesPath(), { force: true });
			} catch {
				// best-effort: an orphaned name list only widens a certificate
			}
		},
		persistDecline: hostsDecline.persist,
	});
}

/**
 * Whether setting up named hosts asks first: only on a machine buncargo never
 * installed the service on. A repair does not ask, and a CA on disk is no
 * consent, since other tools use mkcert.
 */
export function setupNeedsConsent(input: {
	serviceInstalled: boolean;
	/** A service manifest exists: buncargo installed it here before. */
	everInstalled: boolean;
}): boolean {
	return !input.serviceInstalled && !input.everInstalled;
}

export async function ensureHostsReady(
	requireLocalHttps: boolean,
): Promise<HostsEnableResult> {
	// Tailscale mode never reaches here, but must never install the daemon.
	if (profileHostsMode(requireLocalHttps) !== "loopback") {
		return {
			ok: false,
			disabled: true,
			message: requireLocalHttps
				? "Unset BUNCARGO_HOSTS=0 and run outside CI."
				: "Loopback named hosts are off (CI, BUNCARGO_HOSTS=0 or BUNCARGO_HOSTS=tailscale).",
		};
	}

	if (!isHostsPlatformSupported()) {
		return {
			ok: false,
			message: "Named hosts are supported on macOS and Linux only.",
		};
	}

	if (hostsDecline.has()) {
		return {
			ok: false,
			message:
				"Named hosts were declined on this machine. Run `buncargo hosts install` to enable them.",
		};
	}

	if (await isHostsDaemonHealthy()) {
		// Healthy is not the same as usable: a daemon below this CLI's protocol
		// answers health checks, and only a reinstall can move it.
		const stale = describeStaleHostsService();
		return stale
			? await repairStaleService(stale, {
					prompt: isInteractive() ? promptStaleService : undefined,
					reinstall: () => runHostsInstall({ reinstallService: true }),
					caPath: getCaPath,
				})
			: { ok: true, caPath: getCaPath() };
	}

	const staleService = describeStaleHostsService();
	const serviceInstalled = isHostsServiceInstalled();
	const caTrusted = isCaTrusted();
	const firstRun = setupNeedsConsent({
		serviceInstalled,
		everInstalled: readHostsServiceManifest() !== undefined,
	});

	if (!serviceInstalled || !caTrusted || staleService) {
		// Installing prompts for a password, which would hang without a TTY. The
		// squatter lookup lists containers, so it is paid for only here.
		const squatter = describePortSquatter(HOSTS_HTTPS_PORT);
		if (!isInteractive()) {
			return {
				ok: false,
				message:
					staleService ??
					squatter ??
					"Named hosts need one-time setup. Run `buncargo hosts install`.",
			};
		}

		if (firstRun) {
			// Undefined when the developer chose to set up now.
			const notNow: HostsEnableResult | undefined = typedSwitch(
				await promptFirstRun(askFirstRunSetup),
				{
					setup: () => undefined,
					skip: () => ({
						ok: false,
						message: "Skipped named-hosts setup for this run.",
					}),
					decline: () => {
						hostsDecline.persist();
						return {
							ok: false,
							message:
								"Using localhost:port. Run `buncargo hosts install` to enable named URLs later.",
						};
					},
				},
			);
			if (notNow) return notNow;
		}

		try {
			const notes = await runHostsInstall();
			return { ok: true, caPath: getCaPath(), notes };
		} catch (error) {
			return {
				ok: false,
				message: squatter ?? getErrorMessage(error),
			};
		}
	}

	const ready = await ensureHostsDaemonRunning(hostsDaemonProbe());
	if (!ready.ok) {
		return { ok: false, message: ready.message };
	}

	return { ok: true, caPath: getCaPath() };
}

/**
 * What `doctor --fix` does about the named-hosts service.
 *
 * Installing needs a password. Without a terminal the reason is an issue, never
 * a note, so one report never reads as both fixed and broken.
 */
export function hostsServiceFix(input: {
	installed: boolean;
	stale: string | undefined;
	wedged: boolean;
	interactive: boolean;
}):
	| { action: "none" }
	| { action: "install"; note: string }
	| { action: "needs-terminal"; issue: string } {
	const { installed, stale, wedged, interactive } = input;
	if (installed && !stale && !wedged) return { action: "none" };

	if (!interactive) {
		const why =
			stale ??
			(wedged
				? "Named-hosts service is not serving its routes."
				: "Named-hosts service is not installed.");
		return {
			action: "needs-terminal",
			issue: `${why} Fixing it needs your password: run \`buncargo hosts install\` (or \`buncargo doctor --fix\`) in a terminal.`,
		};
	}

	const note = stale
		? "Reinstalled the named-hosts service after a stale install"
		: wedged
			? "Reloaded the named-hosts service, which was not serving its routes"
			: "Installed the named-hosts service";
	return { action: "install", note };
}

/** A named-hosts problem `doctor --fix` could not repair, by what it is about. */
export interface HostsFixIssue {
	kind: "ca" | "service" | "daemon" | "other";
	message: string;
}

/**
 * What `doctor --fix` repaired (`fixed`), and what it could not (`issues`):
 * typed, so doctor's own checks do not say the same thing a second time.
 */
export async function doctorFixHosts(): Promise<{
	fixed: string[];
	issues: HostsFixIssue[];
}> {
	const fixed: string[] = [];
	const issues: HostsFixIssue[] = [];

	// A choice, not a fault: `buncargo hosts install` is how it is undone, and
	// doctor says so rather than asking for a password to set up something
	// every run would go on ignoring.
	if (hostsDecline.has()) return { fixed, issues };

	const interactive = isInteractive();
	try {
		const mkcertPath = await ensureMkcert();
		if (!isCaTrusted()) {
			if (!interactive) {
				issues.push({
					kind: "ca",
					message:
						"Named-hosts CA is not trusted, and trusting it needs a password. Run `buncargo hosts install` from a terminal.",
				});
				return { fixed, issues };
			}
			installTrust(mkcertPath);
			fixed.push("Trusted the local mkcert CA");
		}

		// The daemon cannot repair a certificate that lacks a registered hostname.
		await syncCertificateForRoutes(machineMkcert);

		const stale = describeStaleHostsService();
		const installed = isHostsServiceInstalled();
		// An installed service that does not answer, or answers from a route map
		// it stopped refreshing, is reloaded rather than reported as fine.
		const wedged = installed && !stale && (await isHostsDaemonWedged());
		const fix = hostsServiceFix({ installed, stale, wedged, interactive });

		const needsTerminal = typedSwitch(fix, "action", {
			none: () => false,
			install: ({ note }) => {
				const { kept } = installHostsService(machineServiceInstall());
				if (kept) {
					issues.push({ kind: "service", message: kept });
				} else {
					fixed.push(note);
				}
				return false;
			},
			"needs-terminal": ({ issue }) => {
				issues.push({ kind: "service", message: issue });
				return true;
			},
		});
		if (needsTerminal) return { fixed, issues };

		const ready = await ensureHostsDaemonRunning(hostsDaemonProbe(), {
			timeoutMs: SERVICE_START_TIMEOUT_MS,
		});
		if (!ready.ok) issues.push({ kind: "daemon", message: ready.message });
	} catch (error) {
		issues.push({ kind: "other", message: getErrorMessage(error) });
	}

	return { fixed, issues };
}
