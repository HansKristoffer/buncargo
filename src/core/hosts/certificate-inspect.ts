import { existsSync, readFileSync, statSync } from "node:fs";
import { typedSwitch } from "hanzio";
import { FileLockTimeoutError, withFileLock } from "../file-lock";
import { getCertPath, getKeyPath } from "./paths";
import { certificateCovers } from "./plan";

/**
 * Read-only inspection of the proxy's TLS leaf certificate, kept apart from
 * minting so the root `hostsd` bundle carries none of it.
 */

/** A leaf with less than this left is reminted on the next `buncargo dev`. */
const RENEW_BEFORE_MS = 1000 * 60 * 60 * 24 * 30;

/**
 * Always on the leaf, so the proxy can bind before any route exists and a leaf
 * minted for projects still covers the machine once the last one stops.
 */
const ALWAYS_COVERED = ["localhost"];

export function hostnamesForCertificate(hostnames: string[]): string[] {
	return [...new Set([...ALWAYS_COVERED, ...hostnames])].sort();
}

/** The parts of a leaf certificate renewal depends on. */
interface CertificateLeaf {
	names: Set<string>;
	/** Expiry in epoch milliseconds. */
	validTo: number;
}

/** The leaf in a PEM, or `undefined` when its names or expiry cannot be read. */
function parseCertificateLeaf(
	pem: string | Buffer,
): CertificateLeaf | undefined {
	try {
		// Loaded on use: `node:crypto` costs every command that imports this ~10 ms.
		const { X509Certificate } = process.getBuiltinModule("node:crypto");
		const cert = new X509Certificate(pem);
		const names = new Set(
			(cert.subjectAltName ?? "")
				.split(",")
				.map((part) => part.trim().replace(/^DNS:/i, ""))
				.filter(Boolean),
		);
		const validTo = Date.parse(cert.validTo);
		return Number.isNaN(validTo) ? undefined : { names, validTo };
	} catch {
		return undefined;
	}
}

/** The leaf at `certPath`, or `undefined` when it is missing or unreadable. */
function readCertificateLeaf(certPath: string): CertificateLeaf | undefined {
	try {
		return parseCertificateLeaf(readFileSync(certPath));
	} catch {
		return undefined;
	}
}

/** Why a leaf needs reminting for `hostnames`, or `undefined` when it does not. */
type CertificateShortfall =
	| { kind: "uncovered"; hostnames: string[] }
	| { kind: "expiring"; validTo: number };

export function certificateShortfall(
	leaf: CertificateLeaf,
	hostnames: string[],
	now: number,
): CertificateShortfall | undefined {
	// Wildcard-aware, so a new worktree's hostname under `*.myapp.localhost`
	// forces no remint.
	const uncovered = hostnames.filter(
		(hostname) => !certificateCovers(leaf.names, hostname),
	);
	if (uncovered.length > 0) return { kind: "uncovered", hostnames: uncovered };

	if (leaf.validTo - now < RENEW_BEFORE_MS) {
		return { kind: "expiring", validTo: leaf.validTo };
	}

	return undefined;
}

export function certNeedsRenewal(
	certPath: string,
	hostnames: string[],
): boolean {
	const leaf = readCertificateLeaf(certPath);
	return (
		!leaf || certificateShortfall(leaf, hostnames, Date.now()) !== undefined
	);
}

/**
 * How long the daemon waits on a mint before trying again on a later pass.
 * Short, because every other project's route changes queue behind it.
 */
const PAIR_READ_LOCK_MS = 1000;

/**
 * Read the pair the proxy binds, under the same lock minting takes, or
 * `undefined` while a mint holds it.
 */
export async function readCertificatePair(): Promise<
	{ cert: string; key: string } | undefined
> {
	const certPath = getCertPath();
	const keyPath = getKeyPath();
	try {
		return await withFileLock(
			certPath,
			async () => ({
				cert: await Bun.file(certPath).text(),
				key: await Bun.file(keyPath).text(),
			}),
			{ timeoutMs: PAIR_READ_LOCK_MS },
		);
	} catch (error) {
		if (error instanceof FileLockTimeoutError) return undefined;
		throw error;
	}
}

/**
 * Which hostnames a bound certificate answers for, at a given moment, or
 * `undefined` when the certificate cannot be read.
 */
export function certificateServes(
	certPem: string,
): ((hostname: string, now: number) => boolean) | undefined {
	const leaf = parseCertificateLeaf(certPem);
	if (leaf === undefined) return undefined;

	return (hostname, now) =>
		leaf.validTo > now && certificateCovers(leaf.names, hostname);
}

/**
 * Why the daemon cannot serve these hostnames with the certificate on disk.
 */
export function describeCertificateGap(
	hostnames: string[],
): string | undefined {
	const certPath = getCertPath();
	if (!existsSync(certPath)) {
		return `Named-hosts certificate is missing at ${certPath}. Run \`buncargo hosts install\`.`;
	}

	const leaf = readCertificateLeaf(certPath);
	if (!leaf) {
		return `Named-hosts certificate at ${certPath} could not be read. Run \`buncargo hosts install\`.`;
	}

	const now = Date.now();
	const wanted = hostnamesForCertificate(hostnames);
	const shortfall = certificateShortfall(leaf, wanted, now);
	return shortfall && describeCertificateShortfall(shortfall, now);
}

/**
 * Which of the two reasons applies: an expiring certificate reported as "does
 * not cover" sends someone looking for a hostname problem that is not there.
 */
export function describeCertificateShortfall(
	shortfall: CertificateShortfall,
	now: number,
): string {
	return typedSwitch(shortfall, "kind", {
		uncovered: ({ hostnames }) =>
			`Named-hosts certificate does not cover ${hostnames.join(", ")}. Run \`buncargo hosts install\`.`,
		expiring: ({ validTo }) => {
			const day = new Date(validTo).toISOString().slice(0, 10);
			const when = validTo <= now ? `expired on ${day}` : `expires on ${day}`;
			return `Named-hosts certificate ${when}. The next \`buncargo dev\` renews it, or run \`buncargo hosts install\`.`;
		},
	});
}

/**
 * A cheap identity for the certificate on disk: how the daemon and a run notice
 * a remint without parsing the file.
 */
export function certificateFingerprint(): string {
	return [getCertPath(), getKeyPath()]
		.map((path) => {
			try {
				const stat = statSync(path);
				return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
			} catch {
				return "missing";
			}
		})
		.join("|");
}
