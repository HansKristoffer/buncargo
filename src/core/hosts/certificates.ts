import { getErrorMessage } from "hanzio";
import { withFileLock } from "../file-lock";
import { rememberCertNames } from "./cert-names";
import {
	certificateFingerprint,
	certNeedsRenewal,
	hostnamesForCertificate,
} from "./certificate-inspect";
import { ensureMkcert, mintCert, resolvedMkcertPath } from "./mkcert";
import { getCertPath } from "./paths";
import { loadHostRoutes } from "./registry";

/**
 * Minting the one leaf certificate the :443 proxy serves, for every registered
 * hostname on the machine. CLI-side work: the root daemon has no Homebrew on
 * its `PATH` and must not shell out.
 */

/**
 * How long one mint may take. It runs under the certificate lock, which every
 * other run's named hosts wait on, so a hung mkcert must not hold it.
 */
const MINT_TIMEOUT_MS = 30_000;

/**
 * How long a run waits for that lock: longer than one mint may hold it, or the
 * run falls back to `localhost:port` just before it was covered.
 */
const MINT_LOCK_TIMEOUT_MS = MINT_TIMEOUT_MS + 5_000;

/** Where a mint gets `mkcert`: the binary already installed, or a download. */
export interface MkcertSource {
	installed: () => string | undefined;
	download: () => Promise<string>;
}

export const machineMkcert: MkcertSource = {
	installed: resolvedMkcertPath,
	download: ensureMkcert,
};

/** Download `mkcert` for a mint that is due. Asks for no password. */
async function downloadMkcert(mkcert: MkcertSource): Promise<string> {
	try {
		return await mkcert.download();
	} catch (error) {
		const message = getErrorMessage(error);
		throw new Error(
			`mkcert is not available and could not be downloaded (${message}). Run \`buncargo hosts install\`.`,
		);
	}
}

/** Result of {@link syncCertificateForRoutes}, used to skip redundant re-syncs. */
export interface SyncCertificateResult {
	minted: boolean;
	/** {@link certificateFingerprint} as the sync left the pair. */
	fingerprint: string;
}

/**
 * Ensure the proxy certificate covers every hostname in the registry, plus any
 * in `include` that this run is about to register. The renewal check runs under
 * the certificate lock, so a run that waited out another's mint mints nothing.
 */
export async function syncCertificateForRoutes(
	mkcert: MkcertSource,
	options: {
		include?: string[];
		/**
		 * Repo root `include` belongs to. Given, the names are remembered for
		 * it, so this project keeps its coverage while it is not running.
		 */
		root?: string;
		/** Ends the wait for the lock. */
		signal?: AbortSignal;
	} = {},
): Promise<SyncCertificateResult> {
	const certPath = getCertPath();
	const include = options.include ?? [];
	let mkcertPath = mkcert.installed();

	const sync = async (): Promise<SyncCertificateResult | undefined> => {
		const routes = await loadHostRoutes();

		const remembered = await rememberCertNames({
			root: options.root,
			names: include,
		});
		const wanted = hostnamesForCertificate([
			...routes.map((route) => route.hostname),
			...include,
			...remembered,
		]);

		const due = certNeedsRenewal(certPath, wanted);
		if (due) {
			// Downloading can take minutes. Release the lock so the daemon can
			// go on reading the last valid certificate, then recompute the
			// union, which a concurrent run may have widened.
			if (!mkcertPath) return undefined;
			mintCert(wanted, { mkcertPath, timeoutMs: MINT_TIMEOUT_MS });
		}
		return { minted: due, fingerprint: certificateFingerprint() };
	};

	for (;;) {
		const outcome = await withFileLock(certPath, sync, {
			timeoutMs: MINT_LOCK_TIMEOUT_MS,
			signal: options.signal,
		});
		if (outcome) return outcome;

		mkcertPath = await downloadMkcert(mkcert);
	}
}
