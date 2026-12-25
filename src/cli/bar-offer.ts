import { getErrorMessage, typedSwitch } from "hanzio";
import {
	type BarCheckCache,
	HINT_TTL_MS,
	isCacheFresh,
	REQUIRED_TTL_MS,
	readBarCheckCache,
	releaseToHint,
	writeBarCheckCache,
} from "../core/bar-update";
import {
	BAR_APP_NAME,
	barDecline,
	fetchLatestBarRelease,
	findInstalledBar,
	type InstalledBarInfo,
	installBar,
	isBarOfferDisabled,
	isBarSupported,
	openBar,
	readInstalledBarInfo,
} from "../core/menubar";
import { askChoice, claimFirstRunPrompt, isInteractive } from "../core/prompt";
import { REGISTRY_VERSION } from "../core/run-registry";
import * as log from "./log";

/**
 * Offering the menu bar app, once, from `buncargo dev`.
 *
 * Same rules as the named-hosts prompt, and at most one first-run question per
 * run (`claimFirstRunPrompt`). Nearly every run ends at one or two `existsSync`
 * calls; nothing here may cost more.
 */
export async function offerMenuBarApp(signal: AbortSignal): Promise<void> {
	if (!isBarSupported()) return;
	if (isBarOfferDisabled()) return;
	if (barDecline.has()) return;
	if (findInstalledBar()) return;
	if (!isInteractive()) return;
	// Last, because claiming it consumes the run's single prompt slot.
	if (!claimFirstRunPrompt()) return;

	const choice = await askChoice(
		[
			`  buncargo has a menu bar app that lists your running projects and`,
			"  services: open URLs, copy connection strings, TablePlus, stop apps.",
			"",
			"  Enter to install  ·  s to skip this once  ·  n to never ask again",
		],
		[
			{ key: "s", value: "skip" as const },
			{ key: "n", value: "decline" as const },
		],
		"install",
	);

	await typedSwitch(choice, {
		skip: () => {},
		decline: () => {
			barDecline.persist();
			log.info(
				`Skipping ${BAR_APP_NAME}. \`buncargo bar install\` adds it later.`,
			);
		},
		install: async () => {
			// A failed install is one warning and nothing else: this is an optional
			// app and the dev run behind it is already starting.
			try {
				log.info(`Downloading ${BAR_APP_NAME}…`);
				const result = await installBar(signal);
				openBar(result.path);
				log.done(`Installed ${BAR_APP_NAME} ${result.version}`);
			} catch (error) {
				log.warn(
					`Could not install ${BAR_APP_NAME}: ${getErrorMessage(error)}`,
				);
				log.hint("Run `buncargo bar install` to try again.");
			}
		},
	});
}

/**
 * Keep an installed app current, from `buncargo dev`, once the run is
 * published. A GitHub outage must not colour a dev run, so nothing but a
 * required update says that it failed.
 */
export async function checkMenuBarAppUpdate(
	signal: AbortSignal,
): Promise<void> {
	if (!isBarSupported() || isBarOfferDisabled()) return;

	try {
		const installed = readInstalledBarInfo();
		if (!installed) return;
		await updateBar(installed, signal, { fetchLatestBarRelease, installBar });
	} catch {
		// Nothing here is worth a word on a successful dev run.
	}
}

interface BarUpdateDeps {
	fetchLatestBarRelease: typeof fetchLatestBarRelease;
	installBar: typeof installBar;
}

/** Update an app that cannot read this CLI's `runs.json`; hint at a newer release otherwise. */
export async function updateBar(
	installed: InstalledBarInfo,
	signal: AbortSignal,
	deps: BarUpdateDeps,
): Promise<void> {
	const cache = readBarCheckCache();

	if (installed.registryVersion < REGISTRY_VERSION) {
		const failedRecently =
			cache?.updateFailed && isCacheFresh(cache, REQUIRED_TTL_MS);
		if (!failedRecently) await installRequiredUpdate(installed, signal, deps);
		return;
	}

	const checked: Omit<BarCheckCache, "version"> =
		cache && isCacheFresh(cache, HINT_TTL_MS)
			? cache
			: {
					checkedAt: new Date().toISOString(),
					latestVersion: (await deps.fetchLatestBarRelease(signal))?.version,
					hintedVersion: cache?.hintedVersion,
				};
	const newer = releaseToHint({
		current: installed.version,
		latest: checked.latestVersion,
		hinted: checked.hintedVersion,
	});
	if (newer) {
		log.hint(
			`${BAR_APP_NAME} ${newer} is available. Run \`buncargo bar update\``,
		);
	}
	if (newer || checked !== cache) {
		writeBarCheckCache({
			...checked,
			hintedVersion: newer ?? checked.hintedVersion,
		});
	}
}

/** Without asking: the user already said yes to the app, and its menu is empty. */
async function installRequiredUpdate(
	installed: InstalledBarInfo,
	signal: AbortSignal,
	deps: BarUpdateDeps,
): Promise<void> {
	const release = await deps.fetchLatestBarRelease(signal);
	const label = [BAR_APP_NAME, installed.version].filter(Boolean).join(" ");
	log.info(`${label} cannot read this buncargo's runs.json, updating…`);
	try {
		const result = await deps.installBar(signal, release);
		log.done(`Updated ${BAR_APP_NAME} to ${result.version}`);
	} catch (error) {
		if (signal.aborted) return;
		// Or every `dev` downloads a release that is refused again.
		writeBarCheckCache({
			checkedAt: new Date().toISOString(),
			latestVersion: release?.version,
			updateFailed: true,
		});
		log.warn(`Could not update ${BAR_APP_NAME}: ${getErrorMessage(error)}`);
		log.hint("The menu will stay empty until it is updated.");
	}
}
