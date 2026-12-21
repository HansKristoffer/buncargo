import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runSync } from "../process/exec";
import { resolveUserHome } from "../state-paths";
import type { CaTrust } from "./mkcert";

/** NSS lists the SSL, mail and signing trust flags after the nickname.
 * Only C in the first column trusts a CA for TLS servers. Check the actual
 * certificate too, since an older mkcert root can have a similar name. */
export function nssTrust(
	ca: string,
	list: (nickname?: string) => string | undefined,
): CaTrust {
	const names = list();
	if (names === undefined) return "unknown";
	let unknown = false;
	for (const line of names.split("\n")) {
		const match = line.match(/^(.+?)\s+([A-Za-z]*),[A-Za-z]*,[A-Za-z]*\s*$/);
		if (!match || !match[2].includes("C") || !/mkcert/i.test(match[1]))
			continue;
		const pem = list(match[1]);
		if (pem === undefined) unknown = true;
		else if (pem.replace(/\s/g, "") === ca.replace(/\s/g, "")) return "trusted";
	}
	return unknown ? "unknown" : "untrusted";
}

/** Chromium on Linux may use either NSS location, independently of the
 * system store. Inspect existing databases only, never create or change one. */
export function browserTrustWarnings(caPath: string | undefined): string[] {
	if (!caPath || process.platform !== "linux") return [];
	const home = resolveUserHome();
	const data =
		process.env.XDG_DATA_HOME?.trim() || join(home, ".local", "share");
	const databases = [join(home, ".pki", "nssdb"), join(data, "pki", "nssdb")];
	let ca: string;
	try {
		ca = readFileSync(caPath, "utf8");
	} catch {
		return [];
	}
	const warnings: string[] = [];
	for (const db of databases) {
		if (!existsSync(join(db, "cert9.db"))) continue;
		const trust = nssTrust(ca, (nickname) => {
			const args = nickname ? ["-n", nickname, "-a"] : [];
			const result = runSync(["certutil", "-L", "-d", `sql:${db}`, ...args], {
				timeoutMs: 2000,
			});
			return result.exitCode === 0 ? result.stdout : undefined;
		});
		if (trust === "trusted") continue;
		const issue =
			trust === "unknown"
				? "Could not check browser CA trust. Install NSS certutil (libnss3-tools on Debian/Ubuntu) and check access to"
				: "No trusted mkcert root matching the local CA in";
		warnings.push(
			`${issue} ${db}. Import ${caPath} as a trusted website authority in the browser and restart it.`,
		);
	}
	return warnings;
}
