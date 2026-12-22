import { pick } from "hanzio";
import { readClaimStates } from "../container-runtime";
import {
	markOffsetClaimsReclaimed,
	offsetClaimHolder,
} from "../core/offset-claims";
import {
	type ClaimState,
	chooseReclaim,
	formatClaimAge,
	PortBlockExhaustedError,
} from "../core/port-exhaustion";
import { formatWarn } from "../core/style";

/**
 * How many blocks one start may reclaim. Each attempt frees one block; a run
 * that raced for it, or a block another config's claims also touch, costs
 * one more. More than this and the range is not stale, it is in use.
 */
const MAX_PORT_RECLAIMS = 5;

/**
 * Run a claiming allocation; when the range is full, auto-GC stale deleted
 * checkout claims (those with no remaining runs, containers or volumes) and
 * reclaim the highest-priority idle block (abandoned throwaway runs, then
 * idle-TTL-expired checkouts, then live idle checkouts least recently used),
 * say whose, and run it again. What `prepareStartAsync` allocates through, so
 * `dev`, `start()`, `ci` and the prisma path all reclaim. `gcDeleted` drops
 * the stale claims and names them (`gcDeletedOffsetClaims`).
 *
 * Reclaiming marks the claim (`reclaimedAt`) rather than dropping it, and
 * touches no container or volume: the checkout keeps its project name and its
 * database, and its next start allocates a new block.
 */
export async function allocateReclaiming<T>(
	allocate: () => T,
	gcDeleted: () => Promise<readonly string[]>,
	signal?: AbortSignal,
): Promise<T> {
	let gcAttempted = false;
	let reclaims = 0;
	for (;;) {
		try {
			return allocate();
		} catch (error) {
			if (!(error instanceof PortBlockExhaustedError)) throw error;

			if (!gcAttempted) {
				gcAttempted = true;
				const dropped = await gcDeleted().catch(() => []);
				signal?.throwIfAborted();
				if (dropped.length > 0) continue;
			}

			const { scan } = error;
			const states = await readClaimStates(scan.claims).catch(() => undefined);
			if (!states) {
				throw new PortBlockExhaustedError(scan, { reclaim: "unreadable" });
			}

			if (reclaims >= MAX_PORT_RECLAIMS) {
				throw new PortBlockExhaustedError(scan, {
					reclaim: "taken-meanwhile",
					states,
				});
			}

			await reclaimPortBlock(scan, states);
			reclaims++;
			signal?.throwIfAborted();
		}
	}
}

async function reclaimPortBlock(
	scan: PortBlockExhaustedError["scan"],
	states: Record<string, ClaimState>,
): Promise<void> {
	const { claims } = scan;
	const now = Date.now();
	const choice = chooseReclaim(scan.blocked, claims, states, now);
	if (!choice) {
		throw new PortBlockExhaustedError(scan, { reclaim: "none-idle", states });
	}

	// A claim a run used since the scan read it keeps its block; the next
	// attempt reads the claims afresh, and that run's claim is too recent to
	// choose again.
	const marked = await markOffsetClaimsReclaimed(
		pick(claims, choice.keys),
		new Date(now).toISOString(),
	);

	for (const key of marked) {
		const claim = claims[key];
		const kind = claim.throwaway ? "throwaway, idle" : "idle";
		console.warn(
			formatWarn(
				`Every port block was claimed: reclaimed offset ${claim.offset} from ${offsetClaimHolder(key, claim)} (${kind}, last used ${formatClaimAge(key, claim, now)} ago). That checkout gets new ports on its next start; its containers, volumes and project name are untouched.`,
			),
		);
	}
}
