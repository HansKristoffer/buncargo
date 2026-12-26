import { isString } from "hanzio";
import { checkoutDeleted } from "../checkout-presence";
import { arrayOf, type Guarded, object } from "../json-shape";
import { defineListRegistry } from "../registry-file";
import { chownToInvokingUser, stateFilePath } from "../state-paths";

/**
 * The certificate names each project wants, remembered across runs, so a
 * project that stops and starts again forces no remint (which drops every
 * proxied websocket). Retired only when the checkout is gone from disk: a
 * missing route cannot tell "stopped" from "removed".
 */

const REGISTRY_VERSION = 1;

export function getCertNamesPath(): string {
	return stateFilePath("cert-names.json");
}

const isCertNameEntry = object({
	/** Repo root the names belong to. */
	root: isString,
	/** Hostnames and wildcards, as `certificateHostnames` produced them. */
	names: arrayOf(isString),
	/** Read by nothing here, but installed CLIs require it. */
	updatedAt: isString,
});

export type CertNameEntry = Guarded<typeof isCertNameEntry>;

const registry = defineListRegistry<CertNameEntry>({
	version: REGISTRY_VERSION,
	key: "projects",
	isEntry: isCertNameEntry,
	afterWrite: chownToInvokingUser,
});

/** Drop entries whose checkout is gone. */
export function pruneCertNameEntries(
	entries: CertNameEntry[],
): CertNameEntry[] {
	return entries.filter((entry) => !checkoutDeleted(entry.root));
}

/**
 * Record this project's names and return every name the certificate should
 * carry, across all projects still on disk.
 *
 * Callers hold the certificate lock, so this does not take one of its own.
 */
export async function rememberCertNames(input: {
	root?: string;
	names: string[];
}): Promise<string[]> {
	const path = getCertNamesPath();
	const stored = await registry.read(path);
	const live = pruneCertNameEntries(stored);

	// An empty name list is never a recording: a caller that only wants the
	// union must not be able to erase a project's coverage by omission.
	const { root } = input;
	const names = [...new Set(input.names)].sort();
	const current = live.find((entry) => entry.root === root);
	const changed =
		root && names.length > 0 && current?.names.join(",") !== names.join(",");
	const next = changed
		? [
				...live.filter((entry) => entry.root !== root),
				{ root, names, updatedAt: new Date().toISOString() },
			]
		: live;

	// Only when something actually changed: this runs on every dev start, and
	// the daemon watches this directory. Pruning only ever removes entries.
	if (changed || live.length !== stored.length) {
		await registry.write(path, next);
	}

	return [...new Set(next.flatMap((entry) => entry.names))].sort();
}
