import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	type BarFolders,
	type BarRelease,
	type BundleCopy,
	barDecline,
	downloadBarRelease,
	getBarManifestPath,
	installDirectory,
	isBarOfferDisabled,
	readBarManifest,
	readBundleInfo,
	readInstalledBarInfo,
	removeInstalledBars,
	replaceBundle,
} from "./menubar";
import { NOT_CI, useTempHome, withEnv } from "./test-env.testing";

const home = useTempHome();

/** The install folders, with `system` standing in for `/Applications`. */
function folders(system: string): BarFolders {
	return { system, user: join(home(), "Applications") };
}

/** A bundle with the `Info.plist` shape `menubar/scripts/package.sh` writes. */
function writeBundle(
	path: string,
	options: { version?: string; registryVersion?: number } = {},
): string {
	mkdirSync(join(path, "Contents"), { recursive: true });
	const keys = [
		options.version === undefined
			? ""
			: `\t<key>CFBundleShortVersionString</key>\n\t<string>${options.version}</string>`,
		options.registryVersion === undefined
			? ""
			: `\t<key>BuncargoRegistryVersion</key>\n\t<integer>${options.registryVersion}</integer>`,
	].filter(Boolean);
	writeFileSync(
		join(path, "Contents", "Info.plist"),
		`<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>CFBundleName</key>\n\t<string>BuncargoBar</string>\n${keys.join("\n")}\n</dict>\n</plist>\n`,
	);
	return path;
}

const manifest = {
	version: 1,
	path: "/Applications/BuncargoBar.app",
	appVersion: "1.2.3",
	installedAt: "2026-11-11T00:00:00.000Z",
};

function writeManifest(fields: Record<string, unknown>): void {
	mkdirSync(join(home(), ".buncargo"), { recursive: true });
	writeFileSync(
		getBarManifestPath(),
		JSON.stringify({ ...manifest, ...fields }),
	);
}

describe("readBundleInfo", () => {
	it("reads the version and the registry version a build stamped", () => {
		const bundle = writeBundle(join(home(), "BuncargoBar.app"), {
			version: "0.4.0",
			registryVersion: 2,
		});
		expect(readBundleInfo(bundle)).toEqual({
			path: bundle,
			version: "0.4.0",
			registryVersion: 2,
		});
	});

	// Every bundle released before the key existed decodes v1. Reading those as
	// "unknown" would mean either nagging them forever or never updating them.
	it("assumes v1 for a bundle built before the key existed", () => {
		const bundle = writeBundle(join(home(), "Old.app"), { version: "0.1.0" });
		expect(readBundleInfo(bundle).registryVersion).toBe(1);
	});

	it("survives a missing or unreadable plist", () => {
		const bundle = join(home(), "Broken.app");
		mkdirSync(bundle, { recursive: true });
		expect(readBundleInfo(bundle)).toEqual({
			path: bundle,
			registryVersion: 1,
		});
	});
});

describe("readInstalledBarInfo", () => {
	it("follows the manifest to a bundle outside the standard locations", () => {
		const bundle = writeBundle(join(home(), "custom", "BuncargoBar.app"), {
			version: "1.2.3",
			registryVersion: 7,
		});
		writeManifest({ path: bundle });
		expect(readInstalledBarInfo()).toEqual({
			path: bundle,
			version: "1.2.3",
			registryVersion: 7,
		});
	});
});

describe("readBarManifest", () => {
	// The manifest is a file in the user's home: what it says is read, not
	// trusted, and a field of the wrong shape is left out.
	it("keeps only the fields that check out", () => {
		writeManifest({ cli: { program: 1 }, extra: true });
		expect(readBarManifest()).toEqual(manifest);
	});
});

describe("the install offer", () => {
	it("is off in CI and behind BUNCARGO_BAR=0", () => {
		const disabledIn = (env: Record<string, string>) =>
			withEnv(
				{ ...NOT_CI, BUNCARGO_BAR: undefined, ...env },
				isBarOfferDisabled,
			);
		expect(disabledIn({ CI: "true" })).toBe(true);
		expect(disabledIn({ BUNCARGO_BAR: "0" })).toBe(true);
		expect(disabledIn({})).toBe(false);
	});

	it("remembers a decline until it is reset", () => {
		expect(barDecline.has()).toBe(false);
		barDecline.persist();
		expect(barDecline.has()).toBe(true);
		barDecline.clear();
		expect(barDecline.has()).toBe(false);
	});
});

describe("installDirectory", () => {
	it("installs into the system directory when it is writable", () => {
		expect(installDirectory(folders(home()))).toBe(home());
	});

	it.skipIf(process.getuid?.() === 0)(
		"falls back to ~/Applications when the system directory is read-only",
		() => {
			const system = join(home(), "system");
			mkdirSync(system, { mode: 0o555 });
			expect(installDirectory(folders(system))).toBe(
				join(home(), "Applications"),
			);
		},
	);

	it("updates a copy in place where its folder is writable", () => {
		// Installed to ~/Applications earlier; /Applications became writable since.
		const existing = writeBundle(
			join(home(), "Applications", "BuncargoBar.app"),
		);
		expect(installDirectory(folders(home()), existing)).toBe(
			join(home(), "Applications"),
		);
	});
});

describe("removeInstalledBars", () => {
	it("removes every copy, including the second one an update left", () => {
		const system = join(home(), "system");
		const systemCopy = writeBundle(join(system, "BuncargoBar.app"));
		const userCopy = writeBundle(
			join(home(), "Applications", "BuncargoBar.app"),
		);
		writeManifest({ path: userCopy });

		expect(removeInstalledBars(folders(system))).toBe(true);
		expect(existsSync(systemCopy)).toBe(false);
		expect(existsSync(userCopy)).toBe(false);
		expect(existsSync(getBarManifestPath())).toBe(false);
		expect(removeInstalledBars(folders(system))).toBe(false);
	});
});

describe("replaceBundle", () => {
	/** v1 installed and v2 beside it; `left` reads what the swap left. */
	function installedAndIncoming() {
		const applications = join(home(), "Applications");
		const target = writeBundle(join(applications, "BuncargoBar.app"), {
			version: "1.0.0",
		});
		const source = writeBundle(join(home(), "incoming", "BuncargoBar.app"), {
			version: "2.0.0",
		});
		const left = () => ({
			version: readBundleInfo(target).version,
			files: readdirSync(applications),
		});
		return { source, target, left };
	}

	it.each<[string, BundleCopy, string]>([
		[
			"the new one cannot be copied",
			() => {
				throw new Error("No space left on device");
			},
			"No space left on device",
		],
		// Nothing staged: the rename throws once the installed app is moved aside.
		["the swap fails", () => {}, "ENOENT"],
	])("keeps the installed app when %s", (_, copy, error) => {
		const { source, target, left } = installedAndIncoming();
		expect(() => replaceBundle(source, target, copy)).toThrow(error);
		expect(left()).toEqual({ version: "1.0.0", files: ["BuncargoBar.app"] });
	});

	it("swaps the new app in and leaves nothing beside it", () => {
		const { source, target, left } = installedAndIncoming();
		replaceBundle(source, target, (from, to) =>
			cpSync(from, to, { recursive: true }),
		);
		expect(left()).toEqual({ version: "2.0.0", files: ["BuncargoBar.app"] });
	});
});

describe("downloadBarRelease", () => {
	const release: BarRelease = {
		version: "1.0.0",
		zipUrl: "https://downloads.example/BuncargoBar.zip",
		checksumUrl: "https://downloads.example/BuncargoBar.zip.sha256",
	};
	const checksumOf = (payload: string) =>
		new Response(
			`${createHash("sha256").update(payload).digest("hex")}  BuncargoBar.zip\n`,
		);

	it("stops the download when the run's signal fires", async () => {
		const run = new AbortController();
		const to = join(home(), "bar.zip");
		let cancelled = false;
		await expect(
			downloadBarRelease(release, to, {
				signal: run.signal,
				fetch: async (url) =>
					url === release.checksumUrl
						? checksumOf("the app")
						: new Response(
								new ReadableStream(
									{
										// The first chunk arrives, then the run ends.
										pull(stream) {
											stream.enqueue(new Uint8Array([1]));
											run.abort(new Error("the run ended"));
										},
										cancel() {
											cancelled = true;
										},
									},
									{ highWaterMark: 0 },
								),
							),
			}),
		).rejects.toThrow("the run ended");
		expect(cancelled).toBe(true);
		expect(readdirSync(home())).toEqual([]);
	});

	it("refuses a zip that does not match the published checksum", async () => {
		const to = join(home(), "bar.zip");
		await expect(
			downloadBarRelease(release, to, {
				signal: new AbortController().signal,
				fetch: async (url) =>
					url === release.checksumUrl
						? checksumOf("the app")
						: new Response("something else"),
			}),
		).rejects.toThrow("checksum did not match");
		expect(readdirSync(home())).toEqual([]);
	});
});
