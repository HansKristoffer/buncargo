import { spawnSync } from "node:child_process";
import {
	accessSync,
	constants,
	existsSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isBoolean, isRecord, isString, timeoutSignal } from "hanzio";
import { childProcessEnv } from "./child-env";
import { installConnectBundle } from "./connect/bundle";
import { pollUntil } from "./deadline";
import { withFileLock } from "./file-lock";
import { arrayOf, object } from "./json-shape";
import { runSync } from "./process/exec";
import { declineMarker } from "./prompt";
import { readJsonDocumentSync, writeJsonDocumentSync } from "./registry-file";
import { REGISTRY_VERSION } from "./run-registry";
import { barOfferOptedOut, isCI } from "./runtime-flags";
import { chownToInvokingUser, stateFilePath } from "./state-paths";
import { downloadToolAsset, type ToolFetch } from "./tool-install";

/**
 * Installing and updating BuncargoBar, whose only updater is this CLI. The app
 * is optional: a failure here must never read as a broken `buncargo dev`.
 */

export const BAR_APP_NAME = "BuncargoBar";
const BAR_BUNDLE_NAME = `${BAR_APP_NAME}.app`;
const MANIFEST_VERSION = 1;

/** The `runs.json` schema a bundle decodes, stamped by `package.sh`; without the key, v1. */
const REGISTRY_VERSION_KEY = "BuncargoRegistryVersion";
const ASSUMED_REGISTRY_VERSION = 1;

/** Short: a hung connection must not keep a dev run's event loop alive. */
const RELEASE_FETCH_TIMEOUT_MS = 5000;

/** How long a polite quit gets before `pkill`. */
const QUIT_TIMEOUT_MS = 3000;
const QUIT_POLL_MS = 100;

// 100, not 20: CLI releases share this list and only the `bar-v` ones count.
const RELEASES_ENDPOINT =
	"https://api.github.com/repos/HansKristoffer/buncargo/releases?per_page=100";
/** Tags for the app, kept apart from the CLI's own `v*` tags. */
const BAR_TAG_PREFIX = "bar-v";

export const barDecline = declineMarker("bar-declined");

export interface BarManifest {
	cli?: { program: string; script: string };
	version: number;
	/** Absolute path to the installed `.app` bundle. */
	path: string;
	appVersion: string;
	installedAt: string;
}

export function getBarManifestPath(): string {
	return stateFilePath("bar.json");
}

/** The manifest built from the fields that checked out, never the raw value. */
function parseBarManifest(value: unknown): BarManifest | undefined {
	if (!isRecord(value) || value.version !== MANIFEST_VERSION) return undefined;
	const { path, appVersion, installedAt, cli } = value;
	if (
		typeof path !== "string" ||
		typeof appVersion !== "string" ||
		typeof installedAt !== "string"
	) {
		return undefined;
	}
	return {
		version: MANIFEST_VERSION,
		path,
		appVersion,
		installedAt,
		...(isRecord(cli) &&
		typeof cli.program === "string" &&
		typeof cli.script === "string"
			? { cli: { program: cli.program, script: cli.script } }
			: {}),
	};
}

export function readBarManifest(): BarManifest | undefined {
	return readJsonDocumentSync(getBarManifestPath(), parseBarManifest);
}

function writeBarManifest(
	path: string,
	appVersion: string,
	script: string,
): void {
	writeJsonDocumentSync(
		getBarManifestPath(),
		{
			version: MANIFEST_VERSION,
			path,
			appVersion,
			installedAt: new Date().toISOString(),
			cli: { program: process.execPath, script },
		} satisfies BarManifest,
		{ afterWrite: chownToInvokingUser },
	);
}

/** Refresh the receiver command even when the menu app itself is already current. */
export async function rememberBarCli(): Promise<void> {
	await withFileLock(getBarManifestPath(), async () => {
		const manifest = readBarManifest();
		if (!manifest) return;

		writeJsonDocumentSync(
			getBarManifestPath(),
			{
				...manifest,
				cli: { program: process.execPath, script: installConnectBundle() },
			},
			{ afterWrite: chownToInvokingUser },
		);
	});
}

/** The folders the app is installed in: the machine's, then the user's own. */
export interface BarFolders {
	system: string;
	user: string;
}

function machineBarFolders(): BarFolders {
	return { system: "/Applications", user: join(homedir(), "Applications") };
}

/** Where the bundle can live, most preferred first. */
function candidateBundlePaths(folders: BarFolders): string[] {
	return [
		join(folders.system, BAR_BUNDLE_NAME),
		join(folders.user, BAR_BUNDLE_NAME),
	];
}

/** The installed app's path. Runs on every `buncargo dev`, so it never spawns a process. */
export function findInstalledBar(): string | undefined {
	const manifest = readBarManifest();
	if (manifest && existsSync(manifest.path)) return manifest.path;
	return candidateBundlePaths(machineBarFolders()).find((path) =>
		existsSync(path),
	);
}

export interface InstalledBarInfo {
	path: string;
	/** `CFBundleShortVersionString`, or `undefined` for an unreadable plist. */
	version?: string;
	/** The `runs.json` schema this bundle decodes. */
	registryVersion: number;
}

/** What the installed bundle says about itself, on the `buncargo dev` path too. */
export function readInstalledBarInfo(): InstalledBarInfo | undefined {
	const path = findInstalledBar();
	return path ? readBundleInfo(path) : undefined;
}

/** Read from `Info.plist` by regex: a `plutil` spawn costs more than the file. */
export function readBundleInfo(path: string): InstalledBarInfo {
	let plist = "";
	try {
		plist = readFileSync(join(path, "Contents", "Info.plist"), "utf-8");
	} catch {
		// An unreadable plist still leaves an app we know the path of. Treat it
		// as the oldest thing it could be rather than as not installed.
		return { path, registryVersion: ASSUMED_REGISTRY_VERSION };
	}
	return {
		path,
		version: plistValue(plist, "CFBundleShortVersionString") || undefined,
		registryVersion:
			Number(plistValue(plist, REGISTRY_VERSION_KEY)) ||
			ASSUMED_REGISTRY_VERSION,
	};
}

function plistValue(plist: string, key: string): string | undefined {
	const pattern = new RegExp(
		`<key>${key}</key>\\s*<(?:string|integer)>([^<]*)<`,
	);
	return pattern.exec(plist)?.[1]?.trim();
}

export function isBarSupported(): boolean {
	return process.platform === "darwin";
}

/** Whether the install offer is off: `BUNCARGO_BAR=0`, or CI. */
export function isBarOfferDisabled(): boolean {
	return barOfferOptedOut() || isCI();
}

export interface BarRelease {
	version: string;
	zipUrl: string;
	checksumUrl?: string;
}

const isReleaseList = arrayOf(
	object({
		tag_name: isString,
		prerelease: isBoolean,
		assets: arrayOf(object({ name: isString, browser_download_url: isString })),
	}),
);

/** The newest app release. Not `releases/latest`: that is usually a CLI `v*` tag. */
export async function fetchLatestBarRelease(
	signal?: AbortSignal,
): Promise<BarRelease | undefined> {
	const response = await fetch(RELEASES_ENDPOINT, {
		headers: { Accept: "application/vnd.github+json" },
		signal: timeoutSignal(RELEASE_FETCH_TIMEOUT_MS, signal),
	});
	if (!response.ok) {
		throw new Error(`GitHub returned ${response.status} listing releases`);
	}
	const releases: unknown = await response.json();
	if (!isReleaseList(releases)) return undefined;

	for (const { tag_name: tag, prerelease, assets } of releases) {
		if (!tag.startsWith(BAR_TAG_PREFIX) || prerelease) continue;

		const assetUrl = (suffix: string) =>
			assets.find((asset) => asset.name.endsWith(suffix))?.browser_download_url;
		const zipUrl = assetUrl(".zip");
		if (!zipUrl) continue;

		return {
			version: tag.slice(BAR_TAG_PREFIX.length),
			zipUrl,
			checksumUrl: assetUrl(".zip.sha256"),
		};
	}
	return undefined;
}

/** The published checksum is one line: the digest, then the file name. */
const MAX_CHECKSUM_BYTES = 4096;

/**
 * Download the release's zip to `to`, verified against the checksum the
 * release workflow publishes beside it, bounded in time and size, and stopped
 * when `signal` fires. A release without a readable checksum is not installed.
 */
export async function downloadBarRelease(
	release: BarRelease,
	to: string,
	options: { signal?: AbortSignal; fetch?: ToolFetch },
): Promise<void> {
	if (!release.checksumUrl) {
		throw new Error(
			"The release has no checksum for the app; not installing it.",
		);
	}

	const checksumPath = `${to}.sha256`;
	await downloadToolAsset(release.checksumUrl, checksumPath, {
		...options,
		maxBytes: MAX_CHECKSUM_BYTES,
		timeoutMs: RELEASE_FETCH_TIMEOUT_MS,
	});

	const sha256 = readFileSync(checksumPath, "utf8").trim().split(/\s+/)[0];
	rmSync(checksumPath, { force: true });
	if (!sha256 || !/^[a-f0-9]{64}$/i.test(sha256)) {
		throw new Error("The app's published checksum is not a sha256 digest.");
	}

	await downloadToolAsset(release.zipUrl, to, { ...options, sha256 });
}

/**
 * Where to install: over the `existing` bundle when its folder is writable, so
 * an update leaves one copy; else `/Applications` when we can write it, the
 * user's own otherwise. Never asks for a password: an optional menu bar app is
 * not worth a sudo prompt.
 */
export function installDirectory(
	folders: BarFolders,
	existing?: string,
): string {
	for (const directory of [existing && dirname(existing), folders.system]) {
		if (!directory) continue;
		try {
			accessSync(directory, constants.W_OK);
			return directory;
		} catch {
			// Not ours to write: try the next.
		}
	}
	return folders.user;
}

export interface BarInstallResult {
	path: string;
	version: string;
	/** The app was running before the swap and was started again after it. */
	relaunched?: boolean;
}

/**
 * Download and install the app, replacing any copy already there. The manifest
 * lock keeps two `buncargo dev`s from racing on one bundle; the download stops
 * when `signal` fires. `found` is the release, when the caller already looked
 * it up.
 */
export async function installBar(
	signal?: AbortSignal,
	found?: BarRelease,
): Promise<BarInstallResult> {
	if (!isBarSupported()) {
		throw new Error(`${BAR_APP_NAME} is macOS only.`);
	}

	const release = found ?? (await fetchLatestBarRelease(signal));
	if (!release) {
		throw new Error(
			`No ${BAR_APP_NAME} release published yet. Build it from source with \`buncargo bar install --source\`.`,
		);
	}

	return withFileLock(
		getBarManifestPath(),
		() => applyRelease(release, signal),
		{ signal },
	);
}

async function applyRelease(
	release: BarRelease,
	signal: AbortSignal | undefined,
): Promise<BarInstallResult> {
	const discoveryScript = installConnectBundle();
	const workspace = mkdtempSync(join(tmpdir(), "buncargo-bar-"));
	try {
		const zipPath = join(workspace, "bar.zip");
		await downloadBarRelease(release, zipPath, { signal });

		const extracted = join(workspace, "extracted");
		// Not `unzip`: only `ditto` reliably keeps the bundle's code signature.
		const unzip = run(["ditto", "-x", "-k", zipPath, extracted]);
		if (unzip.exitCode !== 0) {
			throw new Error(unzip.stderr.trim() || "could not expand the archive");
		}

		const source = join(extracted, BAR_BUNDLE_NAME);
		if (!existsSync(source)) {
			throw new Error(`The release archive has no ${BAR_BUNDLE_NAME} in it.`);
		}

		// A CLI release can go out before its matching `bar-v*` one: an app that
		// cannot read this registry would only show an empty menu.
		const { registryVersion } = readBundleInfo(source);
		if (registryVersion < REGISTRY_VERSION) {
			throw new Error(
				`${BAR_APP_NAME} ${release.version} reads runs.json v${registryVersion}, but this buncargo writes v${REGISTRY_VERSION}. No compatible release is published yet.`,
			);
		}

		// Quit before replacing: a bundle swapped out from under a running app
		// leaves it half-updated. Only an app that was running is relaunched.
		const wasRunning = await quitBar();

		const target = join(
			installDirectory(machineBarFolders(), findInstalledBar()),
			BAR_BUNDLE_NAME,
		);
		try {
			replaceBundle(source, target, dittoCopy);
		} catch (error) {
			// The installed app is untouched: put it back as it was.
			if (wasRunning) openBar(target);
			throw error;
		}

		// The bundle is ad-hoc signed, so Gatekeeper would otherwise refuse a
		// download the user did not open through Finder themselves.
		run(["xattr", "-dr", "com.apple.quarantine", target]);

		writeBarManifest(target, release.version, discoveryScript);
		barDecline.clear();
		if (wasRunning) openBar(target);
		return { path: target, version: release.version, relaunched: wasRunning };
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
}

/** Copies a bundle from one path to another, or throws why it could not. */
export type BundleCopy = (from: string, to: string) => void;

const dittoCopy: BundleCopy = (from, to) => {
	const copy = run(["ditto", from, to]);
	if (copy.exitCode !== 0) {
		throw new Error(copy.stderr.trim() || `could not copy the app to ${to}`);
	}
};

/**
 * Put the bundle at `source` where `target` is, swapping only once it is
 * fully copied beside it, so a failed copy (a full disk, a revoked
 * permission) never leaves no app at all. Throws with the installed bundle as
 * it was.
 */
export function replaceBundle(
	source: string,
	target: string,
	copy: BundleCopy,
): void {
	// Beside the target, so the swap is a rename on one volume. Not `.app`:
	// LaunchServices would register a half-copied bundle.
	const staged = `${target}.incoming`;
	const previous = `${target}.previous`;

	rmSync(staged, { recursive: true, force: true });
	let movedAside = false;
	try {
		copy(source, staged);
		rmSync(previous, { recursive: true, force: true });
		if (existsSync(target)) {
			renameSync(target, previous);
			movedAside = true;
		}
		renameSync(staged, target);
	} catch (error) {
		// Put the installed app back rather than leave none.
		if (movedAside) renameSync(previous, target);
		rmSync(staged, { recursive: true, force: true });
		throw error;
	}

	rmSync(previous, { recursive: true, force: true });
}

/**
 * Build and install from `menubar/` in a checkout of this repo, under the
 * manifest lock `installBar` takes, so a `dev` updating the app meanwhile
 * waits rather than writing over the same bundle.
 */
export async function installBarFromSource(
	repoRoot: string,
): Promise<BarInstallResult> {
	return withFileLock(getBarManifestPath(), async () => {
		const discoveryScript = installConnectBundle();
		const script = join(repoRoot, "menubar", "scripts", "package.sh");
		if (!existsSync(script)) {
			throw new Error(`No menubar sources at ${script}.`);
		}
		const build = spawnSync("bash", [script, "--install", "--open"], {
			env: childProcessEnv(),
			stdio: "inherit",
		});
		if (build.status !== 0) {
			throw new Error("Building the app from source failed.");
		}
		const path = findInstalledBar();
		if (!path) {
			throw new Error("The build finished but no app bundle was installed.");
		}
		writeBarManifest(path, "source", discoveryScript);
		barDecline.clear();
		return { path, version: "source" };
	});
}

export function openBar(path: string): void {
	run(["open", path]);
}

export function isBarRunning(): boolean {
	return run(["pgrep", "-x", BAR_APP_NAME]).exitCode === 0;
}

/**
 * Quit a running app, politely first so it removes its status item, and say
 * whether it was running. Both callers replace or remove the bundle next, so
 * this must not return while the process still holds it.
 */
async function quitBar(): Promise<boolean> {
	if (!isBarRunning()) return false;

	run(["osascript", "-e", `quit app "${BAR_APP_NAME}"`]);

	const quit = await pollUntil(() => !isBarRunning(), {
		timeoutMs: QUIT_TIMEOUT_MS,
		intervalMs: QUIT_POLL_MS,
	});
	if (!quit) run(["pkill", "-x", BAR_APP_NAME]);
	return true;
}

/** Under the manifest lock, so an update in flight cannot reinstall behind it. */
export async function uninstallBar(): Promise<boolean> {
	return withFileLock(getBarManifestPath(), async () => {
		await quitBar();
		return removeInstalledBars(machineBarFolders());
	});
}

/**
 * Remove every copy of the bundle and the manifest. An update that could not
 * write over a copy in `/Applications` installs a second one in
 * `~/Applications`, so there can be two. Whether any was there.
 */
export function removeInstalledBars(folders: BarFolders): boolean {
	const manifest = readBarManifest();
	const knownPaths = [
		...(manifest ? [manifest.path] : []),
		...candidateBundlePaths(folders),
	];
	const copies = [...new Set(knownPaths)].filter((path) => existsSync(path));

	for (const path of copies) rmSync(path, { recursive: true, force: true });
	rmSync(getBarManifestPath(), { force: true });

	return copies.length > 0;
}

/** A macOS tool run to completion, in the environment of a child buncargo starts. */
function run(argv: readonly string[]) {
	return runSync(argv, { env: childProcessEnv() });
}
