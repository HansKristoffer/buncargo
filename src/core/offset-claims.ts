import { isRecord, isString } from "hanzio";
import { sameCheckoutPath } from "./canonical-path";
import { checkoutDeleted } from "./checkout-presence";
import { withFileLock, withFileLockSync } from "./file-lock";
import { arrayOf, type Guard, object } from "./json-shape";
import {
	readJsonDocumentStrictSync,
	readJsonDocumentSync,
	type StateFileUnreadableError,
	type StateFileVersionError,
	writeJsonDocumentSync,
} from "./registry-file";
import { stateFilePath } from "./state-paths";

/**
 * Which checkout owns which port offset, machine-wide (`~/.buncargo/offsets.json`).
 *
 * Offsets are a hash of the project and worktree into 90 slots, and a machine
 * with 25 worktrees of one project has collisions by arithmetic. Seen only
 * while the other checkout runs, a collision would make a checkout's ports
 * depend on which started first. A claim makes the first assignment stick:
 * the allocator skips an offset another checkout holds, running or not.
 *
 * A developer's dev claim lives as long as its checkout directory: allocation
 * ignores one whose directory is gone, which is the only signal that separates
 * "not running" from "no longer exists". When every block is claimed, a
 * claiming start reclaims the block of the checkout started least recently
 * that has no run and no containers. The claim is the only record of a
 * checkout's block: nothing in the checkout repeats it.
 *
 * Holding a block and naming a project are separate. A claim that gave up its
 * block ({@link OffsetClaim.reclaimedAt}) still records which checkout runs
 * under its project name, which is what attributes the project's volumes:
 * the sweep drops a deleted checkout's claim only once its volumes are
 * settled.
 *
 * A throwaway environment's claim (suffixed, or any in CI) gives up its block
 * when its stack is torn down: CI runners keep their directories between
 * jobs, so their claims would fill every block of the machine. The sweep retires
 * such a claim once nothing of its project is left, no container and no
 * volume.
 *
 * A suffixed environment (`withSuffix`, `buncargo ci`, an E2E stack) hashes to
 * its own offset and claims it under its own key, so it never replaces its
 * checkout's dev claim. Without claims, parallel suffixed runs that hash alike
 * probe before any has bound a port, and all take the same block.
 *
 * A claim's project name is the other half: no two existing checkouts may
 * claim one name (see {@link projectNameClaimant}).
 */

const VERSION = 1;

/**
 * A claim used this recently is never reclaimed or released by a stack's
 * teardown with no run on record, whatever its state: a start allocates
 * before it records its run, and in between (the named-hosts prompt, the menu
 * bar offer, a `prisma` command that records none, a CI job's setup) it has a
 * fresh claim, no run and no container yet.
 */
export const RECLAIM_MIN_IDLE_MS = 3_600_000;

/**
 * Idle age after which a stopped checkout's claim counts as expired (7 days)
 * and is reclaimed ahead of recently idle checkouts when every port block is
 * taken.
 */
export const RECLAIM_IDLE_TTL_MS = 7 * 86_400_000;

export interface OffsetClaim {
	offset: number;
	/**
	 * The block's ports when it was claimed, sorted. Two configs collide on a
	 * port without sharing an offset: api 3000 at offset 1100 and admin 4000 at
	 * offset 100 are both 4100.
	 */
	ports: number[];
	projectName: string;
	/** When the claim last changed: its offset, ports or project name. */
	updatedAt: string;
	/**
	 * When a claiming run last started on the block. What "least recently
	 * used" means when a full range reclaims an idle claim, and what
	 * `ports release --idle` measures.
	 */
	usedAt: string;
	/**
	 * When the claim gave up its block: a full range or `ports release --idle`
	 * gave it to other checkouts, or the throwaway run that made it was torn
	 * down. The claim stays, holding no block: it still keeps the checkout's
	 * project name to itself and its volumes known to `prune` and the sweep.
	 * The checkout's next claiming run claims a block again, at `offset` when
	 * it is still free.
	 */
	reclaimedAt?: string;
	/** Set on a suffixed claim, whose key is not the bare root. */
	root?: string;
	suffix?: string;
	/**
	 * Made by a run that should not outlive it: a suffixed environment, or
	 * any in CI. Its teardown gives up the block, and when the run was killed
	 * before that, the sweep frees it once nothing of the run is left.
	 */
	throwaway?: true;
	/**
	 * When a sweep first found the checkout deleted. Its volumes wait for a
	 * later pass to find it still gone (see `settleDeletedCheckouts`).
	 */
	deletedSeenAt?: string;
	/** Port allocation mode that produced this claim (`"offset"` or `"slab"`). */
	mode?: "offset" | "slab";
}

/**
 * Where a checkout's claim is stored. Never parsed: a suffixed claim carries its
 * `root` and `suffix`, and a dev claim's key is its root.
 */
export function offsetClaimKey(root: string, suffix?: string): string {
	return suffix ? `${root}#${suffix}` : root;
}

/** The checkout a claim belongs to. */
export function offsetClaimRoot(key: string, claim: OffsetClaim): string {
	return claim.root ?? key;
}

/** How a claim's holder reads in messages: its checkout, and its suffix if any. */
export function offsetClaimHolder(key: string, claim: OffsetClaim): string {
	const root = offsetClaimRoot(key, claim);
	return claim.suffix ? `${root} (${claim.suffix})` : root;
}

export function getOffsetClaimsPath(): string {
	return stateFilePath("offsets.json");
}

function validate(value: unknown): Record<string, OffsetClaim> | undefined {
	if (!isRecord(value) || value.version !== VERSION || !isRecord(value.claims))
		return undefined;
	return Object.fromEntries(
		Object.entries(value.claims).flatMap(([key, claim]) => {
			const valid = validateClaim(claim);
			return valid ? [[key, valid]] : [];
		}),
	);
}

function writeOffsetClaims(claims: Record<string, OffsetClaim>): void {
	writeJsonDocumentSync(getOffsetClaimsPath(), { version: VERSION, claims });
}

const isInteger: Guard<number> = (value): value is number =>
	Number.isInteger(value);

const isRequiredClaim = object({
	offset: isInteger,
	ports: arrayOf(isInteger),
	projectName: isString,
	updatedAt: isString,
	usedAt: isString,
});

/**
 * A claim from its checked fields. An optional field of the wrong type is
 * dropped rather than the claim, which still names its checkout's block.
 */
function validateClaim(value: unknown): OffsetClaim | undefined {
	if (!isRecord(value)) return undefined;
	const fields: Record<string, unknown> = value;
	if (!isRequiredClaim(value)) return undefined;
	const { offset, ports, projectName, updatedAt, usedAt } = value;
	const claim: OffsetClaim = { offset, ports, projectName, updatedAt, usedAt };
	for (const key of [
		"reclaimedAt",
		"root",
		"suffix",
		"deletedSeenAt",
	] as const) {
		const field = fields[key];
		if (isString(field)) claim[key] = field;
	}
	if (fields.throwaway === true) claim.throwaway = true;
	if (fields.mode === "offset" || fields.mode === "slab")
		claim.mode = fields.mode;
	return claim;
}

/**
 * Every claim, including those of deleted checkouts the sweep has not settled.
 *
 * A file this version cannot read is no claims, unless `strict`: then it
 * throws {@link StateFileUnreadableError} ({@link StateFileVersionError} for a
 * newer version), and only a missing file is no claims. Every
 * read-modify-write reads strictly. Several buncargo versions share this
 * file, and a write that took an unreadable one for empty would drop every
 * other checkout's claim: its block, its project name, and `prune`'s record
 * that its volumes are a database.
 */
export function readAllOffsetClaims(
	options: { strict?: boolean } = {},
): Record<string, OffsetClaim> {
	const path = getOffsetClaimsPath();
	if (!options.strict) return readJsonDocumentSync(path, validate) ?? {};
	return (
		readJsonDocumentStrictSync(path, {
			version: VERSION,
			validate,
			invalid: `not a valid version ${VERSION} offsets document; move it aside to let buncargo assign every checkout's ports again`,
		}) ?? {}
	);
}

/**
 * Change the claims under the claims lock, read strictly, and write them back
 * when `change` returns the keys it changed.
 */
async function updateOffsetClaims(
	change: (claims: Record<string, OffsetClaim>) => string[],
): Promise<string[]> {
	return withFileLock(getOffsetClaimsPath(), async () => {
		const claims = readAllOffsetClaims({ strict: true });
		const changed = change(claims);
		if (changed.length > 0) writeOffsetClaims(claims);
		return changed;
	});
}

/** Only confirmed deletion retires a checkout from allocation. */
export function claimCheckoutExists(key: string, claim: OffsetClaim): boolean {
	return !checkoutDeleted(offsetClaimRoot(key, claim));
}

/** The claims of `claims` whose checkouts still exist. */
export function existingCheckoutClaims(
	claims: Record<string, OffsetClaim>,
): Record<string, OffsetClaim> {
	return Object.fromEntries(
		Object.entries(claims).filter(([key, claim]) =>
			claimCheckoutExists(key, claim),
		),
	);
}

/**
 * Every claim whose checkout still exists, by {@link offsetClaimKey}. One this
 * user cannot read counts as existing.
 */
export function readOffsetClaims(): Record<string, OffsetClaim> {
	return existingCheckoutClaims(readAllOffsetClaims());
}

/**
 * Stamp `at` on the claims under `seen` whose checkouts are still gone and
 * carry no stamp yet, and clear the stamp of those under `back`, whose
 * checkouts are there again.
 */
export async function markDeletedOffsetClaims(input: {
	seen: readonly string[];
	back: readonly string[];
	at: string;
}): Promise<void> {
	if (input.seen.length === 0 && input.back.length === 0) return;
	await updateOffsetClaims((claims) => {
		const stamped = input.seen.filter((key) => {
			const claim = claims[key];
			return (
				claim !== undefined &&
				claim.deletedSeenAt === undefined &&
				checkoutDeleted(offsetClaimRoot(key, claim))
			);
		});
		for (const key of stamped) claims[key].deletedSeenAt = input.at;

		const cleared = input.back.filter((key) => {
			const claim = claims[key];
			return (
				claim?.deletedSeenAt !== undefined && claimCheckoutExists(key, claim)
			);
		});
		for (const key of cleared) delete claims[key].deletedSeenAt;
		return [...stamped, ...cleared];
	});
}

/** Drop the claims under `keys` whose checkouts are still gone. */
export async function dropDeletedOffsetClaims(
	keys: readonly string[],
): Promise<void> {
	if (keys.length === 0) return;
	await updateOffsetClaims((claims) => {
		const dropped = keys.filter((key) => {
			const claim = claims[key];
			return (
				claim !== undefined && checkoutDeleted(offsetClaimRoot(key, claim))
			);
		});
		for (const key of dropped) delete claims[key];
		return dropped;
	});
}

/** Every claim of the checkout at `root`, its dev claim and its suffixed ones, by key. */
export function offsetClaimsOf(root: string): Record<string, OffsetClaim> {
	return Object.fromEntries(
		Object.entries(readAllOffsetClaims()).filter(([key, claim]) =>
			sameCheckoutPath(offsetClaimRoot(key, claim), root),
		),
	);
}

/**
 * Whether a claim is still the one that was read: no run has rewritten or
 * used it since. Compared by what a run changes, not whole: the sweep stamps
 * `deletedSeenAt` on its own.
 */
function unchangedSince(
	current: OffsetClaim | undefined,
	read: OffsetClaim,
): current is OffsetClaim {
	return (
		current !== undefined &&
		current.offset === read.offset &&
		current.projectName === read.projectName &&
		current.updatedAt === read.updatedAt &&
		current.usedAt === read.usedAt
	);
}

/**
 * Drop each claim of `expected` that no run has claimed or used since it was
 * read, under the claims lock: a run that allocates in between rewrites the
 * claim's `usedAt` (`claimOffset`), and so keeps it. Returns the keys it
 * dropped. The claim's project name goes with it, so this is for a claim
 * nothing of its project is left of, or one the person asked to drop.
 */
export async function retireOffsetClaimsIfUnchanged(
	expected: Record<string, OffsetClaim>,
): Promise<string[]> {
	const keys = Object.keys(expected);
	if (keys.length === 0) return [];
	return updateOffsetClaims((claims) => {
		const released = keys.filter((key) =>
			unchangedSince(claims[key], expected[key]),
		);
		for (const key of released) delete claims[key];
		return released;
	});
}

/**
 * The suffixed claims of the stack `projectName` at `root`, as `claims` holds
 * them, that its run on record used: a claim used after `owner` started was
 * allocated by a later job, which has not published its run yet. With no run
 * on record nothing dates the stack, so a claim used in the last
 * {@link RECLAIM_MIN_IDLE_MS} is taken for such a job's and stays.
 */
function suffixedClaimsOf(
	claims: Record<string, OffsetClaim>,
	stack: { projectName: string; root: string },
	owner: { startedAt: string } | null,
	now: number,
): Record<string, OffsetClaim> {
	const usedByOwner = (claim: OffsetClaim) => {
		if (owner !== null) return claim.usedAt <= owner.startedAt;
		const lastUsedMs = Date.parse(claim.usedAt);
		if (Number.isNaN(lastUsedMs)) return false;
		return now - lastUsedMs >= RECLAIM_MIN_IDLE_MS;
	};
	return Object.fromEntries(
		Object.entries(claims).filter(
			([key, claim]) =>
				claim.suffix !== undefined &&
				claim.projectName === stack.projectName &&
				offsetClaimRoot(key, claim) === stack.root &&
				usedByOwner(claim),
		),
	);
}

/**
 * Give up the blocks of a stack whose containers are gone: a throwaway
 * environment (`ci`, an E2E stack) torn down by the sweep or `buncargo stop`
 * rather than by its own `stop()`. A CI runner's directory never goes, so
 * nothing else would free the block. The claims stay, naming the stack's
 * project for its volumes (see {@link markOffsetClaimsReclaimed}).
 *
 * `read` is the claims as they were before the teardown was decided (see
 * {@link suffixedClaimsOf}); a claim a new job of the same directory wrote or
 * used since is its block, and stays.
 */
export async function releaseSuffixedClaimsOf(
	stack: { projectName: string; root: string },
	read: Record<string, OffsetClaim>,
	owner: { startedAt: string } | null,
	now: number,
): Promise<void> {
	await markOffsetClaimsReclaimed(
		suffixedClaimsOf(read, stack, owner, now),
		new Date(now).toISOString(),
	);
}

/**
 * Why the block at `offset` with `ports` is someone else's, or undefined when
 * it is free: another checkout, or another environment of this one, claims the
 * offset or one of the ports. `key` is the asker's own {@link offsetClaimKey},
 * when `claims` holds it.
 */
export function offsetClaimConflict(
	claims: Record<string, OffsetClaim>,
	block: { offset: number; ports: readonly number[] },
	key?: string,
): string | undefined {
	return indexOffsetClaims(claims).conflicts(block, key)[0]?.reason;
}

export interface OffsetClaimIndex {
	conflicts(
		block: { offset: number; ports: readonly number[] },
		key?: string,
	): { key: string; reason: string }[];
}

/** Claims in file order, also grouped by each way their blocks can collide. */
function offsetClaimBuckets(claims: Record<string, OffsetClaim>) {
	const entries = Object.entries(claims).map(([key, claim]) => ({
		key,
		claim,
		holder: offsetClaimHolder(key, claim),
	}));
	const byOffset = new Map<number, typeof entries>();
	const byPort = new Map<number, typeof entries>();
	for (const entry of entries) {
		const offsetList = byOffset.get(entry.claim.offset);
		if (offsetList) offsetList.push(entry);
		else byOffset.set(entry.claim.offset, [entry]);
		for (const port of entry.claim.ports) {
			const portList = byPort.get(port);
			if (portList) portList.push(entry);
			else byPort.set(port, [entry]);
		}
	}
	return { entries, byOffset, byPort };
}

/** Pre-indexed view of `claims` for O(ports) conflict checks across many candidate blocks. */
export function indexOffsetClaims(
	claims: Record<string, OffsetClaim>,
): OffsetClaimIndex {
	const { entries, byOffset, byPort } = offsetClaimBuckets(claims);
	return {
		conflicts(block, key) {
			const found = new Map<string, string>();
			for (const entry of byOffset.get(block.offset) ?? []) {
				if (entry.key === key) continue;
				found.set(
					entry.key,
					`offset ${block.offset} is claimed by ${entry.holder}`,
				);
			}
			for (const port of block.ports) {
				for (const entry of byPort.get(port) ?? []) {
					if (entry.key === key || found.has(entry.key)) continue;
					found.set(
						entry.key,
						`port ${port} is in the block ${entry.holder} claims (offset ${entry.claim.offset})`,
					);
				}
			}
			if (found.size === 0) return [];
			// In `claims` order, so messages are deterministic.
			const ordered: { key: string; reason: string }[] = [];
			for (const entry of entries) {
				const reason = found.get(entry.key);
				if (reason !== undefined) ordered.push({ key: entry.key, reason });
			}
			return ordered;
		},
	};
}

/**
 * Another existing checkout's claim on `projectName` (who holds it, and its
 * checkout), or undefined when no other checkout uses it.
 *
 * The project name decides which containers and volumes a run uses, so two
 * checkouts under one name share a database, and one's `ci` teardown
 * deletes the other's. Their offsets keep them apart only on ports. Claims of
 * this checkout under another spelling of its path are its own.
 */
export function projectNameClaimant(
	claims: Record<string, OffsetClaim>,
	input: { root: string; projectName: string },
): { holder: string; root: string } | undefined {
	for (const [key, claim] of Object.entries(claims)) {
		if (claim.projectName !== input.projectName) continue;
		const root = offsetClaimRoot(key, claim);
		if (!sameCheckoutPath(root, input.root))
			return { holder: offsetClaimHolder(key, claim), root };
	}
	return undefined;
}

/**
 * Record that `root` uses the block at `offset`, made of `ports`.
 *
 * Read-modify-write: call it under {@link withOffsetClaimsLock}, together with
 * the read that chose the offset, or two checkouts starting at once can both
 * take it.
 */
export function claimOffset(input: {
	root: string;
	offset: number;
	ports: readonly number[];
	projectName: string;
	suffix?: string;
	/** See {@link OffsetClaim.throwaway}. */
	throwaway?: boolean;
	/** See {@link OffsetClaim.mode}. */
	mode?: "offset" | "slab";
	/** The strict claims the caller already read under the lock. */
	existingClaims?: Record<string, OffsetClaim>;
}): void {
	const { root, offset, projectName, suffix, mode } = input;
	const throwaway = input.throwaway === true;
	const ports = [...new Set(input.ports)].sort((a, b) => a - b);
	const key = offsetClaimKey(root, suffix);
	const claims = input.existingClaims ?? readAllOffsetClaims({ strict: true });
	const current = claims[key];
	const now = new Date().toISOString();
	const unchanged =
		current?.offset === offset &&
		current.projectName === projectName &&
		current.ports.join() === ports.join() &&
		current.reclaimedAt === undefined &&
		(current.throwaway === true) === throwaway &&
		current.mode === mode;
	// Written on every claiming run, even when nothing else changed: a reclaim
	// that read this claim as idle compares it before marking it
	// (`markOffsetClaimsReclaimed`), so a run that started in between keeps
	// its block.
	claims[key] = unchanged
		? { ...current, usedAt: now }
		: {
				offset,
				ports,
				projectName,
				updatedAt: now,
				usedAt: now,
				...(suffix ? { root, suffix } : {}),
				...(throwaway ? { throwaway: true } : {}),
				...(mode ? { mode } : {}),
			};
	writeOffsetClaims(claims);
}

/** Whether a claim holds its block: every claim does until it gives it up. */
export function offsetClaimHoldsBlock(claim: OffsetClaim): boolean {
	return claim.reclaimedAt === undefined;
}

/**
 * The claims of existing checkouts that hold a block: what allocation skips,
 * and what `doctor` and `buncargo ports` report overlaps from.
 */
export function readHeldOffsetClaims(): Record<string, OffsetClaim> {
	return heldOffsetClaims(readOffsetClaims());
}

/** The claims of `claims` that hold a block. */
export function heldOffsetClaims(
	claims: Record<string, OffsetClaim>,
): Record<string, OffsetClaim> {
	return Object.fromEntries(
		Object.entries(claims).filter(([, claim]) => offsetClaimHoldsBlock(claim)),
	);
}

/**
 * Give up the block of each claim of `expected` (mark it
 * {@link OffsetClaim.reclaimedAt}) if no run has used it since it was read,
 * and its checkout still exists. A claim a run refreshed or rewrote in the
 * meantime keeps its block, and a deleted checkout's holds none anyway. The
 * claim itself stays, the record of its project's owner. Returns the keys it
 * marked.
 */
export async function markOffsetClaimsReclaimed(
	expected: Record<string, OffsetClaim>,
	at: string,
): Promise<string[]> {
	const keys = Object.keys(expected);
	if (keys.length === 0) return [];
	return updateOffsetClaims((claims) => {
		const marked = keys.filter((key) => {
			const current = claims[key];
			return (
				unchangedSince(current, expected[key]) &&
				offsetClaimHoldsBlock(current) &&
				claimCheckoutExists(key, current)
			);
		});
		for (const key of marked) claims[key].reclaimedAt = at;
		return marked;
	});
}

/** Hold the machine-wide claims file across choosing an offset and claiming it. */
export function withOffsetClaimsLock<T>(operation: () => T): T {
	return withFileLockSync(getOffsetClaimsPath(), operation);
}

/** Two claims whose blocks collide, and the ports they share (none known when only their offsets are equal). */
export interface OffsetClaimOverlap {
	holders: [string, string];
	offsets: [number, number];
	ports: number[];
}

/**
 * Pairs of claims that collide by the rule {@link offsetClaimConflict}
 * allocates by: the same offset, or a shared port. A pre-lock race, or two
 * configs whose ports meet through different offsets.
 */
export function overlappingOffsetClaims(
	claims: Record<string, OffsetClaim>,
): OffsetClaimOverlap[] {
	const { entries, byOffset, byPort } = offsetClaimBuckets(claims);
	// Most blocks are disjoint. Only compare possible participants, keeping
	// file order even when a pair shares both the offset and several ports.
	const shared = (bucket: typeof entries | undefined) =>
		bucket !== undefined && bucket.length > 1;
	const candidates = entries.filter(
		({ claim }) =>
			shared(byOffset.get(claim.offset)) ||
			claim.ports.some((port) => shared(byPort.get(port))),
	);

	const overlaps: OffsetClaimOverlap[] = [];
	for (const [index, first] of candidates.entries()) {
		for (let i = index + 1; i < candidates.length; i++) {
			const second = candidates[i];
			const ports = sharedPorts(first.claim, second.claim);
			if (first.claim.offset !== second.claim.offset && ports.length === 0)
				continue;
			overlaps.push({
				holders: [first.holder, second.holder],
				offsets: [first.claim.offset, second.claim.offset],
				ports,
			});
		}
	}
	return overlaps;
}

/** One overlap as a sentence, naming both checkouts and what they share. */
export function describeOffsetClaimOverlap(
	overlap: OffsetClaimOverlap,
): string {
	const [a, b] = overlap.holders;
	const [offset, otherOffset] = overlap.offsets;
	const noun = overlap.ports.length === 1 ? "port" : "ports";
	const shared = `${noun} ${overlap.ports.join(", ")}`;
	if (offset !== otherOffset)
		return `${a} (offset ${offset}) and ${b} (offset ${otherOffset}) both claim ${shared}`;

	const detail = overlap.ports.length > 0 ? ` (${shared})` : "";
	return `${a} and ${b} both claim offset ${offset}${detail}`;
}

function sharedPorts(
	a: { ports: readonly number[] },
	b: { ports: readonly number[] },
): number[] {
	return a.ports.filter((port) => b.ports.includes(port));
}

/** Project names claimed by more than one existing checkout, with their holders. */
export function sharedProjectNameClaims(
	claims: Record<string, OffsetClaim>,
): Map<string, string[]> {
	const byName = new Map<string, { roots: string[]; holders: string[] }>();
	for (const [key, claim] of Object.entries(claims)) {
		const entry = byName.get(claim.projectName) ?? { roots: [], holders: [] };
		const root = offsetClaimRoot(key, claim);
		if (entry.roots.some((other) => sameCheckoutPath(other, root))) continue;
		entry.roots.push(root);
		entry.holders.push(offsetClaimHolder(key, claim));
		byName.set(claim.projectName, entry);
	}
	return new Map(
		[...byName]
			.filter(([, entry]) => entry.holders.length > 1)
			.map(([name, entry]) => [name, entry.holders]),
	);
}
