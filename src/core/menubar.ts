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
import { isRecord } from "hanzio";
import { installConnectBundle } from "./connect/bundle";
import { pollUntil } from "./deadline";
import { withFileLock } from "./file-lock";
import { exec } from "./process/exec";
import { declineMarker } from "./prompt";
import { readJsonDocumentSync, writeJsonDocumentSync } from "./registry-file";
import { barOfferOptedOut, isCI } from "./runtime-flags";
import { shellQuote } from "./shell-quote";
import { chownToInvokingUser, stateFilePath } from "./state-paths";
import { downloadToolAsset, type ToolFetch } from "./tool-install";

/**
 * BuncargoBar, the macOS menu bar app that reads the run registry.
 *
 * The CLI notices that it is missing, offers it once, installs a prebuilt
 * release, and keeps it current. It is the *only* updater: the app itself
 * ships no update checker, and one updater is what keeps two of them from
 * racing on the same bundle. `withFileLock` covers the remaining race, which
 * is two `buncargo dev`s starting at the same moment.
 *
 * Everything here is best-effort. The app is optional; a failed download must
 * read as "not installed" and never as a broken `buncargo dev`.
 */

export const BAR_APP_NAME = "BuncargoBar";
const BAR_BUNDLE_NAME = `${BAR_APP_NAME}.app`;
const BAR_DECLINE_FILENAME = "bar-declined";
const BAR_MANIFEST_FILENAME = "bar.json";
const MANIFEST_VERSION = 1;

/**
 * `Info.plist` key holding the `runs.json` schema the bundle can decode.
 *
 * Stamped by `menubar/scripts/package.sh` from the shared fixture. Bundles
 * built before this key existed decode v1, which is what the fallback says.
 */
const REGISTRY_VERSION_KEY = "BuncargoRegistryVersion";
const ASSUMED_REGISTRY_VERSION = 1;

/** A background check has no user waiting on it, and no right to hang. */
const RELEASE_FETCH_TIMEOUT_MS = 5000;

/** How long a polite quit gets before `pkill`. */
const QUIT_TIMEOUT_MS = 3000;
const QUIT_POLL_MS = 100;

/** An install from `--source`, which has no release version to compare. */
export const BAR_SOURCE_VERSION = "source";

// 100, not 20: CLI releases share this list and only the `bar-v` ones count.
const RELEASES_ENDPOINT =
	"https://api.github.com/repos/HansKristoffer/buncargo/releases?per_page=100";
/** Tags for the app, kept apart from the CLI's own `v*` tags. */
const BAR_TAG_PREFIX = "bar-v";

export const barDecline = declineMarker(BAR_DECLINE_FILENAME);

export interface BarManifest {
	cli?: { program: string; script: string };
	version: number;
	/** Absolute path to the installed `.app` bundle. */
	path: string;
	appVersion: string;
	installedAt: string;
}

export function getBarManifestPath(): string {
	return stateFilePath(BAR_MANIFEST_FILENAME);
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

/**
 * Is the app on this machine?
 *
 * Two `existsSync` calls and one small file read, deliberately: this runs on
 * every `buncargo dev`, and the whole point of the command is to start fast.
 * No Spotlight query, no `mdfind`, no process listing.
 */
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

/**
 * What the installed bundle says about itself.
 *
 * A regex over our own `Info.plist` rather than a `plutil` spawn: this runs on
 * the `buncargo dev` path, the file is written by `package.sh` two lines from
 * the pattern below, and a process spawn costs more than reading it.
 */
export function readInstalledBarInfo(): InstalledBarInfo | undefined {
	const path = findInstalledBar();
	return path ? readBundleInfo(path) : undefined;
}

/** The same read, for a bundle that is not installed yet. */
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
		version: plistString(plist, "CFBundleShortVersionString"),
		registryVersion:
			plistInteger(plist, REGISTRY_VERSION_KEY) ?? ASSUMED_REGISTRY_VERSION,
	};
}

function plistValue(
	plist: string,
	key: string,
	type: "string" | "integer",
): string | undefined {
	const pattern = new RegExp(`<key>${key}</key>\\s*<${type}>([^<]*)</${type}>`);
	return pattern.exec(plist)?.[1]?.trim();
}

function plistString(plist: string, key: string): string | undefined {
	const value = plistValue(plist, key, "string");
	return value ? value : undefined;
}

function plistInteger(plist: string, key: string): number | undefined {
	const value = plistValue(plist, key, "integer");
	if (value === undefined) return undefined;
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) ? parsed : undefined;
}

export function isBarSupported(
	platform: NodeJS.Platform = process.platform,
): boolean {
	return platform === "darwin";
}

/** `BUNCARGO_BAR=0` turns the offer off without persisting a decline. */
export function isBarOfferDisabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return barOfferOptedOut(env) || isCI(env);
}

export interface BarRelease {
	tag: string;
	version: string;
	zipUrl: string;
	checksumUrl?: string;
}

interface GithubAsset {
	name?: unknown;
	browser_download_url?: unknown;
}

interface GithubRelease {
	tag_name?: unknown;
	draft?: unknown;
	prerelease?: unknown;
	assets?: unknown;
}

/**
 * The newest app release.
 *
 * Not `releases/latest`: that endpoint returns whichever release was published
 * most recently across the whole repository, which here is usually a CLI `v7.x`
 * tag with no app in it.
 */
export async function fetchLatestBarRelease(
	signal?: AbortSignal,
): Promise<BarRelease | undefined> {
	const timeout = AbortSignal.timeout(RELEASE_FETCH_TIMEOUT_MS);
	const response = await fetch(RELEASES_ENDPOINT, {
		headers: { Accept: "application/vnd.github+json" },
		// The background check must not keep a dev run's event loop alive on a
		// hung connection.
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	});
	if (!response.ok) {
		throw new Error(`GitHub returned ${response.status} listing releases`);
	}
	const releases = (await response.json()) as GithubRelease[];
	if (!Array.isArray(releases)) return undefined;

	for (const release of releases) {
		const tag = typeof release.tag_name === "string" ? release.tag_name : "";
		if (!tag.startsWith(BAR_TAG_PREFIX)) continue;
		if (release.draft === true || release.prerelease === true) continue;

		const assets = Array.isArray(release.assets)
			? (release.assets as GithubAsset[])
			: [];
		const zip = assets.find(
			(asset) => typeof asset.name === "string" && asset.name.endsWith(".zip"),
		);
		if (!zip || typeof zip.browser_download_url !== "string") continue;

		const checksum = assets.find(
			(asset) =>
				typeof asset.name === "string" && asset.name.endsWith(".zip.sha256"),
		);
		const checksumUrl = checksum?.browser_download_url;

		return {
			tag,
			version: tag.slice(BAR_TAG_PREFIX.length),
			zipUrl: zip.browser_download_url,
			checksumUrl: typeof checksumUrl === "string" ? checksumUrl : undefined,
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
	options: { signal: AbortSignal; fetch?: ToolFetch },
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

export interface BarInstallOptions {
	/** The run's signal: the download stops when it fires. */
	signal: AbortSignal;
	/**
	 * Refuse a release whose bundle cannot decode this `runs.json` version.
	 *
	 * The guard for a CLI release that goes out before its matching `bar-v*`
	 * one: better to keep the old app and say so than to install a second app
	 * that also cannot read the registry.
	 */
	minRegistryVersion?: number;
}

/**
 * Download and install the app, replacing any copy already there.
 *
 * `ditto` rather than `unzip`, matching how the release is packed: it is the
 * only extractor that reliably preserves a bundle's code signature and
 * resource forks.
 *
 * The lock is on the manifest, so two `buncargo dev`s starting together
 * serialise here instead of racing on one bundle, which is the whole reason the
 * CLI is the only updater.
 */
export async function installBar(
	options: BarInstallOptions,
): Promise<BarInstallResult> {
	if (!isBarSupported()) {
		throw new Error(`${BAR_APP_NAME} is macOS only.`);
	}

	const release = await fetchLatestBarRelease(options.signal);
	if (!release) {
		throw new Error(
			`No ${BAR_APP_NAME} release published yet. Build it from source with \`buncargo bar install --source\`.`,
		);
	}

	return withFileLock(
		getBarManifestPath(),
		() => applyRelease(release, options),
		{ signal: options.signal },
	);
}

async function applyRelease(
	release: BarRelease,
	options: BarInstallOptions,
): Promise<BarInstallResult> {
	const discoveryScript = installConnectBundle();
	const workspace = mkdtempSync(join(tmpdir(), "buncargo-bar-"));
	try {
		const zipPath = join(workspace, "bar.zip");
		await downloadBarRelease(release, zipPath, { signal: options.signal });

		const extracted = join(workspace, "extracted");
		const unzip = run(
			`ditto -x -k ${shellQuote(zipPath)} ${shellQuote(extracted)}`,
		);
		if (unzip.exitCode !== 0) {
			throw new Error(unzip.stderr.trim() || "could not expand the archive");
		}

		const source = join(extracted, BAR_BUNDLE_NAME);
		if (!existsSync(source)) {
			throw new Error(`The release archive has no ${BAR_BUNDLE_NAME} in it.`);
		}

		// Before touching the installed copy: a release that still cannot read
		// this CLI's registry is not an upgrade, and swapping it in would only
		// replace one unusable app with another.
		const incoming = readBundleInfo(source);
		const required = options.minRegistryVersion;
		if (required !== undefined && incoming.registryVersion < required) {
			throw new Error(
				`${BAR_APP_NAME} ${release.version} reads runs.json v${incoming.registryVersion}, but this buncargo writes v${required}. No compatible release is published yet.`,
			);
		}

		// Quit before replacing: a bundle swapped out from under a running app
		// is how you get a half-updated one, and relaunching is only honest if
		// it was running to begin with.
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
		run(`xattr -dr com.apple.quarantine ${shellQuote(target)}`);

		writeBarManifest(target, release.version, discoveryScript);
		barDecline.clear();
		if (wasRunning) openBar(target);
		return { path: target, version: release.version, relaunched: wasRunning };
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
}

/** Copies a bundle from one path to another; whether it did, and why not. */
export type BundleCopy = (
	from: string,
	to: string,
) => { ok: true } | { ok: false; error: string };

const dittoCopy: BundleCopy = (from, to) => {
	const copy = run(`ditto ${shellQuote(from)} ${shellQuote(to)}`);
	return copy.exitCode === 0
		? { ok: true }
		: { ok: false, error: copy.stderr.trim() };
};

/**
 * Put the bundle at `source` where `target` is, swapping only once it is
 * fully copied beside it. Removing the installed copy first left no app at
 * all when the copy failed (a full disk, a revoked permission). Throws with
 * the installed bundle as it was.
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
	const copied = copy(source, staged);
	if (!copied.ok) {
		rmSync(staged, { recursive: true, force: true });
		throw new Error(copied.error || `could not install to ${target}`);
	}

	rmSync(previous, { recursive: true, force: true });

	const installed = existsSync(target);
	if (installed) renameSync(target, previous);

	try {
		renameSync(staged, target);
	} catch (error) {
		// Put the installed app back rather than leave none.
		if (installed) renameSync(previous, target);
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
		const script = join(repoRoot, "menubar", "scripts", "install.sh");
		if (!existsSync(script)) {
			throw new Error(`No menubar sources at ${script}.`);
		}
		const result = run(`bash ${shellQuote(script)}`, { verbose: true });
		if (result.exitCode !== 0) {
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

export function openBar(path?: string): void {
	const bundle = path ?? findInstalledBar();
	if (!bundle) throw new Error(`${BAR_APP_NAME} is not installed.`);
	run(`open ${shellQuote(bundle)}`);
}

export function isBarRunning(): boolean {
	return run(`pgrep -x ${BAR_APP_NAME}`).exitCode === 0;
}

/**
 * Quit a running app and wait for it to actually go.
 *
 * `osascript` asks politely, which is what lets the app tear its status item
 * down; `pkill` is the backstop for one that ignores the request. Both callers
 * remove or replace the bundle next, so returning while the process still
 * holds it is the bug this exists to prevent.
 *
 * Returns whether it was running, which is what decides a relaunch.
 */
async function quitBar(): Promise<boolean> {
	if (!isBarRunning()) return false;

	run(`osascript -e 'quit app "${BAR_APP_NAME}"'`);

	const quit = await pollUntil(() => !isBarRunning(), {
		timeoutMs: QUIT_TIMEOUT_MS,
		intervalMs: QUIT_POLL_MS,
	});
	if (!quit) run(`pkill -x ${BAR_APP_NAME}`);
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

/** `exec` with the arguments this module never varies. */
function run(command: string, options: { verbose?: boolean } = {}) {
	return exec(
		command,
		process.cwd(),
		{},
		{
			throwOnError: false,
			verbose: options.verbose ?? false,
		},
	);
}
