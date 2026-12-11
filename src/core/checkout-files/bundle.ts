import { isRecord } from "hanzio";
import { sha256Hex } from "../sha256";
import { checkoutPathError } from "./spec";
import {
	MAX_FILE_BYTES,
	readStoreData,
	readStoreManifest,
	withStoreLock,
	writeStoreEntries,
} from "./store";

/**
 * A file store as one JSON document, for moving it between machines without
 * agentgate: `buncargo files export | ssh box 'cd app && buncargo files import'`.
 */

const BUNDLE_KIND = "buncargo-checkout-files";
const BUNDLE_VERSION = 1;

interface BundleFile {
	path: string;
	sha256: string;
	updatedAt: string;
	machine: boolean;
	/** The exact bytes, base64. */
	data: string;
}

export interface Bundle {
	kind: typeof BUNDLE_KIND;
	version: typeof BUNDLE_VERSION;
	repoKey: string;
	files: BundleFile[];
}

/** Every entry of a store; `machine` ones only when asked. */
export async function exportBundle(
	dir: string,
	repoKey: string,
	options: { includeMachine?: boolean } = {},
): Promise<Bundle> {
	return withStoreLock(dir, () => {
		const files: BundleFile[] = [];
		const entries = Object.entries(readStoreManifest(dir)?.files ?? {}).sort();

		for (const [path, entry] of entries) {
			if (entry.machine && !options.includeMachine) continue;

			// An unreadable data file is skipped, so an export during a write
			// lacks that file instead of carrying bytes the manifest disowns.
			const read = readStoreData(dir, path, entry);
			if (read.kind !== "ok") continue;
			files.push({
				path,
				sha256: entry.sha256,
				updatedAt: entry.updatedAt,
				machine: entry.machine,
				data: read.data.toString("base64"),
			});
		}

		return { kind: BUNDLE_KIND, version: BUNDLE_VERSION, repoKey, files };
	});
}

/** A bundle's text, validated down to each file's hash. Throws naming the problem. */
export function parseBundle(text: string): Bundle {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error("The input is not a checkout files bundle (not JSON).");
	}

	if (!isRecord(value) || value.kind !== BUNDLE_KIND)
		throw new Error(
			"The input is not a checkout files bundle. Make one with `buncargo files export`.",
		);
	if (value.version !== BUNDLE_VERSION)
		throw new Error(
			`The bundle has version ${JSON.stringify(value.version)}, this buncargo reads ${BUNDLE_VERSION}. Update buncargo.`,
		);

	const { repoKey, files } = value;
	if (typeof repoKey !== "string" || !Array.isArray(files))
		throw new Error("The bundle has no repoKey or files.");

	return {
		kind: BUNDLE_KIND,
		version: BUNDLE_VERSION,
		repoKey,
		files: files.map(parseBundleFile),
	};
}

function parseBundleFile(entry: unknown): BundleFile {
	const fields: Record<string, unknown> = isRecord(entry) ? entry : {};
	const { path, data, updatedAt, machine, sha256: hash } = fields;

	if (typeof path !== "string")
		throw new Error(`Bundle entry ${JSON.stringify(path)} is not a path.`);
	const pathError = checkoutPathError(path);
	if (pathError)
		throw new Error(`Bundle entry ${JSON.stringify(path)} ${pathError}.`);

	if (
		typeof data !== "string" ||
		typeof updatedAt !== "string" ||
		typeof machine !== "boolean"
	)
		throw new Error(`Bundle entry ${path} is incomplete.`);

	const bytes = Buffer.from(data, "base64");
	if (bytes.length > MAX_FILE_BYTES)
		throw new Error(`Bundle entry ${path} is larger than 1 MiB.`);
	if (typeof hash !== "string" || sha256Hex(bytes) !== hash)
		throw new Error(
			`Bundle entry ${path} does not match its sha256; the bundle is damaged.`,
		);
	return { path, sha256: hash, updatedAt, machine, data };
}

/** Write a bundle's files into a store, keeping their `updatedAt`. */
export async function importBundle(dir: string, bundle: Bundle): Promise<void> {
	await withStoreLock(dir, () => {
		writeStoreEntries(
			dir,
			readStoreManifest(dir),
			bundle.files.map((file) => ({
				path: file.path,
				data: Buffer.from(file.data, "base64"),
				machine: file.machine,
				updatedAt: file.updatedAt,
			})),
		);
	});
}
