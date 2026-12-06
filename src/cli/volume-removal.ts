import type { VolumeReport } from "../container-runtime";
import { type OffsetClaim, readAllOffsetClaims } from "../core/offset-claims";
import { confirm } from "../core/prompt";
import { StateFileUnreadableError } from "../core/registry-file";
import { plural } from "../core/style";
import * as log from "./log";

/**
 * What `gc` and `prune` say and ask before removing deleted checkouts'
 * volumes: one wording, and kept out of either command so neither loads the
 * other's graph.
 */

/** Every port claim, or undefined (said) when `offsets.json` cannot be read. */
export function readClaimsOrSay(): Record<string, OffsetClaim> | undefined {
	try {
		return readAllOffsetClaims({ strict: true });
	} catch (error) {
		if (!(error instanceof StateFileUnreadableError)) throw error;
		log.error(`${error.message}. Nothing was removed.`);
		return undefined;
	}
}

/** The deleted checkouts' volumes a removal would destroy, said before asking. */
export function listProposedVolumes(proposed: readonly VolumeReport[]): void {
	log.line();
	log.info(
		`${plural(proposed.length, "volume")} of deleted checkouts, with no containers and no run:`,
	);
	for (const { volume, verdict } of proposed) {
		log.line(`  ${volume.name}  (${volume.project}: ${verdict.reason})`);
	}
	log.line();
	log.warn("Removing these destroys their data, databases included.");
}

/** Ask once for every listed volume; Enter keeps them. */
export function confirmVolumeRemoval(
	proposed: readonly VolumeReport[],
): Promise<boolean> {
	return confirm({
		question: `Remove ${plural(proposed.length, "volume")}? This cannot be undone.`,
		yes: "remove",
		no: "keep them",
	});
}
