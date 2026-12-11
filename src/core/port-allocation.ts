import { mapValues } from "hanzio";
import type { ContainerRuntimeAdapter } from "../container-runtime/types";
import type {
	ContainerRuntimeName,
	PortAllocationMode,
	PortOffsetProvenance,
} from "../types";
import { simpleHash } from "./hash";
import {
	claimOffset,
	existingCheckoutClaims,
	heldOffsetClaims,
	indexOffsetClaims,
	type OffsetClaim,
	offsetClaimConflict,
	offsetClaimHoldsBlock,
	offsetClaimKey,
	projectNameClaimant,
	readAllOffsetClaims,
	readOffsetClaims,
	withOffsetClaimsLock,
} from "./offset-claims";
import { type BlockedOffset, PortBlockExhaustedError } from "./port-exhaustion";
import { enclosingWorktreeName, type PortMap } from "./ports";
import {
	type CheckoutStacks,
	classifyPortOccupant,
	createPortOwnerSnapshot,
	formatPortOwner,
	type PortOwner,
	withBindProbe,
} from "./process";
import {
	cliName,
	effectivePortMode,
	portOffsetOverride,
} from "./runtime-flags";
import { formatWarn } from "./style";

export const PORT_OFFSET_STEP = 100;
const PORT_OFFSET_MIN = 100;
/**
 * The last offset the hash spreads checkouts over. Fixed: changing it would
 * move every checkout's hashed block, and the URLs of every one without a
 * claim. The search for a free block goes further ({@link maxPortOffset}).
 */
const HASHED_OFFSET_MAX = 9000;
const PORT_OFFSET_BUCKETS =
	(HASHED_OFFSET_MAX - PORT_OFFSET_MIN) / PORT_OFFSET_STEP + 1;
/**
 * The first port of Linux's ephemeral range (32768-60999); macOS's starts
 * higher, at 49152. The kernel hands these to outgoing connections, so a block
 * in it would now and then find a port taken by a browser's or a database
 * client's socket and move. Allocated ports stay below the lower of the two.
 */
const EPHEMERAL_PORT_FLOOR = 32768;

/** First base port used by compact contiguous port slabs (`portMode: "slab"`). */
export const SLAB_PORT_MIN = 10_000;

/** Minimum port count per slab; larger stacks grow in multiples of this stride. */
export const SLAB_STRIDE_BASE = 32;

/**
 * Whether a stored claim was allocated in `"slab"` mode rather than `"offset"` mode.
 * Reads the persisted `claim.mode` when present, falling back to checking whether
 * `ports` contains `offset` (slab slot 0) for claims written before `mode` was stored.
 */
export function isSlabClaim(
	claim: Pick<OffsetClaim, "offset" | "ports" | "mode">,
): boolean {
	if (claim.mode !== undefined) return claim.mode === "slab";
	return claim.ports.includes(claim.offset);
}

/**
 * Deterministic contiguous slot offsets (`0..totalSlots-1`) for every service,
 * secondary port, app, and app `extraPorts` in `"slab"` mode.
 */
export function slabSlotMap(
	services: Readonly<Record<string, PortedService>>,
	apps: Readonly<Record<string, PortedApp>> | undefined,
): { slots: Record<string, number>; totalSlots: number } {
	const slots: Record<string, number> = {};
	let nextSlot = 0;
	for (const [name, config] of Object.entries(services)) {
		if (config.port !== undefined) slots[name] = nextSlot++;
		if (config.secondaryPort) slots[`${name}Secondary`] = nextSlot++;
	}
	if (apps) {
		for (const [name, config] of Object.entries(apps)) {
			if (config.port !== undefined) {
				slots[name] = nextSlot++;
				nextSlot += config.extraPorts?.length ?? 0;
			}
		}
	}
	return { slots, totalSlots: nextSlot };
}

/** Stride for a slab holding `totalSlots` ports (always a multiple of {@link SLAB_STRIDE_BASE}). */
export function slabStride(totalSlots: number): number {
	return Math.max(
		SLAB_STRIDE_BASE,
		Math.ceil(totalSlots / SLAB_STRIDE_BASE) * SLAB_STRIDE_BASE,
	);
}

function slabBucketCount(stride: number): number {
	return Math.max(
		1,
		Math.floor((EPHEMERAL_PORT_FLOOR - SLAB_PORT_MIN) / stride),
	);
}

/** Hashed slab base port in `[SLAB_PORT_MIN, EPHEMERAL_PORT_FLOOR - stride]`. */
export function computeBaseSlab(options: {
	projectPrefix: string;
	worktreeName?: string | null;
	suffix?: string;
	worktreeIsolation?: boolean;
	stride?: number;
}): number {
	const {
		projectPrefix,
		worktreeName,
		suffix,
		worktreeIsolation = true,
		stride = SLAB_STRIDE_BASE,
	} = options;
	const parts = [projectPrefix];
	if (worktreeIsolation && worktreeName) {
		parts.push(worktreeName);
	}
	if (suffix) {
		parts.push(suffix);
	}
	const count = slabBucketCount(stride);
	const bucket = simpleHash(parts.join(":")) % count;
	return SLAB_PORT_MIN + bucket * stride;
}

function candidateSlabs(hashed: number, max: number, stride: number): number[] {
	const count = Math.floor((max - SLAB_PORT_MIN) / stride) + 1;
	const first = Math.floor((hashed - SLAB_PORT_MIN) / stride);
	return Array.from(
		{ length: count },
		(_, index) => SLAB_PORT_MIN + ((first + index) % count) * stride,
	);
}

/**
 * The highest offset a search for a free block tries: as far as the config's
 * highest port can go and stay below {@link EPHEMERAL_PORT_FLOOR}, and never
 * below the hashed range.
 */
export function maxPortOffset(ports: readonly number[]): number {
	const highest = Math.max(0, ...ports);
	const fits =
		Math.floor((EPHEMERAL_PORT_FLOOR - 1 - highest) / PORT_OFFSET_STEP) *
		PORT_OFFSET_STEP;
	return Math.max(HASHED_OFFSET_MAX, fits);
}

export interface PortPlan {
	offset: number;
	ports: PortMap;
	provenance: PortOffsetProvenance;
	portMode: PortAllocationMode;
}

export function computeBaseOffset(options: {
	projectPrefix: string;
	worktreeName?: string | null;
	suffix?: string;
	worktreeIsolation?: boolean;
}): number {
	const {
		projectPrefix,
		worktreeName,
		suffix,
		worktreeIsolation = true,
	} = options;
	const parts = [projectPrefix];
	if (worktreeIsolation && worktreeName) {
		parts.push(worktreeName);
	}
	if (suffix) {
		parts.push(suffix);
	}
	const bucket = simpleHash(parts.join(":")) % PORT_OFFSET_BUCKETS;
	return PORT_OFFSET_MIN + bucket * PORT_OFFSET_STEP;
}

/**
 * Every block an allocation tries, in order: the hashed one, up to `max`,
 * then around from the first, so a checkout that hashes high still reaches
 * the blocks below it.
 */
function candidateOffsets(hashed: number, max: number): number[] {
	const count = (max - PORT_OFFSET_MIN) / PORT_OFFSET_STEP + 1;
	const first = (hashed - PORT_OFFSET_MIN) / PORT_OFFSET_STEP;
	return Array.from(
		{ length: count },
		(_, index) =>
			PORT_OFFSET_MIN + ((first + index) % count) * PORT_OFFSET_STEP,
	);
}

/** The ports a service declares: a resolved one or one as written. */
export interface PortedService {
	port?: number;
	secondaryPort?: number;
}

/** The ports an app declares: a resolved one or one as written. */
export interface PortedApp {
	port?: number;
	extraPorts?: readonly number[];
}

/**
 * Build the full `name -> port` map for a config, with `offset` applied.
 *
 * Services contribute their `port` plus a `<name>Secondary` entry when they
 * declare a `secondaryPort`; apps contribute their `port`. This is the single
 * place port numbers are derived, so base ports (offset 0) and shifted ports
 * always agree on key naming.
 */
export function buildPortMap(
	services: Readonly<Record<string, PortedService>>,
	apps: Readonly<Record<string, PortedApp>> | undefined,
	offset = 0,
): Record<string, number> {
	const ports: Record<string, number> = {};
	for (const [name, config] of Object.entries(services)) {
		if (config.port !== undefined) ports[name] = config.port + offset;
		if (config.secondaryPort) {
			ports[`${name}Secondary`] = config.secondaryPort + offset;
		}
	}
	if (apps) {
		for (const [name, config] of Object.entries(apps)) {
			if (config.port !== undefined) ports[name] = config.port + offset;
		}
	}
	return ports;
}

/**
 * Each app's `extraPorts`, moved with the app's own port, keyed
 * `<app>#<index>`: they are claimed and probed with the block, but are no
 * port of the config's, so they never reach the env.
 */
function extraPortMap(
	apps: Readonly<Record<string, PortedApp>> | undefined,
	ports: Record<string, number>,
	basePorts: Record<string, number>,
	portMode: PortAllocationMode = "offset",
): Record<string, number> {
	return Object.fromEntries(
		Object.entries(apps ?? {}).flatMap(([name, app]) => {
			const port = ports[name];
			const base = basePorts[name];
			if (port === undefined || base === undefined) return [];
			return (app.extraPorts ?? []).map((extra, index) => [
				`${name}#${index}`,
				portMode === "slab" ? port + 1 + index : extra + port - base,
			]);
		}),
	);
}

/**
 * Every app's `extraPorts` as this checkout holds them, moved with the app's
 * own port (`ports`, the allocated map; `apps`, the ports as configured).
 */
export function allocatedExtraPorts(
	apps: Readonly<Record<string, PortedApp>>,
	ports: Readonly<Record<string, number>>,
	portMode: PortAllocationMode = "offset",
): number[] {
	const basePorts = buildPortMap({}, apps, 0);
	return Object.values(extraPortMap(apps, { ...ports }, basePorts, portMode));
}

/** The app or service an entry of the port map (or {@link extraPortMap}) belongs to. */
function portOwnerName(key: string): string {
	return key.split("#")[0] ?? key;
}

function shiftPorts(
	basePorts: Record<string, number>,
	offset: number,
): Record<string, number> {
	return mapValues(basePorts, (port) => port + offset);
}

/**
 * A clause naming who holds `port`, to embed in a sentence. `runtime` is the
 * selected backend, so a container on the other one says how to stop it.
 */
export function describePortConflict(
	port: number,
	owner: PortOwner | null,
	runtime?: ContainerRuntimeName,
	checkout?: CheckoutStacks,
): string {
	if (!owner) return `port ${port} is in use`;
	return formatPortOwner(port, owner, { runtime, checkout }).replace(/\.$/, "");
}

function findForeignConflict(
	ports: Record<string, number>,
	options: {
		root: string;
		projectName: string;
		runtime?: ContainerRuntimeName;
		getOwner: (port: number) => PortOwner | null;
	},
): { name: string; port: number; owner: PortOwner } | null {
	for (const [name, port] of Object.entries(ports)) {
		const owner = options.getOwner(port);
		const action = classifyPortOccupant(owner, options);
		if (action === "fail" && owner) {
			return { name, port, owner };
		}
	}
	return null;
}

/**
 * A port-ownership lookup backed by one reading of the system.
 *
 * The shifted blocks this allocator may fall through to are not known up
 * front, so only the base ports are pre-batched for the working-directory
 * lookup; a shifted block that turns out to be occupied costs one extra call.
 */
function snapshotOwnerLookup(
	cwdPorts: Record<string, number>,
): (port: number) => PortOwner | null {
	const snapshot = createPortOwnerSnapshot({
		cwdPorts: Object.values(cwdPorts),
	});
	return (port) => snapshot.owner(port);
}

/** What decides an environment's block: its checkout, its config and its suffix. */
export interface PortPlanInput {
	projectPrefix: string;
	projectName: string;
	root: string;
	services: Readonly<Record<string, PortedService>>;
	apps?: Readonly<Record<string, PortedApp>>;
	suffix?: string;
	worktreeName?: string | null;
	worktreeIsolation?: boolean;
	/** Port allocation strategy (`"offset"` or `"slab"`). Overridden by `BUNCARGO_PORT_MODE`. */
	portMode?: PortAllocationMode;
	/**
	 * Ports outside the map that the block also holds (Tailscale Serve's HTTPS
	 * ports): claimed with it and checked against other checkouts' claims, so
	 * none lands on another block, but never probed, because the checkout's
	 * own serve entry on one fails the bind probe like a stranger would.
	 */
	companionPorts?: (ports: Record<string, number>) => number[];
}

export interface AllocatePortBlockInput extends PortPlanInput {
	/**
	 * Claim the block in `~/.buncargo/offsets.json`, so no other checkout or
	 * environment takes it. Without it the allocation is a dry run: it probes
	 * and writes nothing.
	 */
	claim: boolean;
	/**
	 * The claim should not outlive its run (a suffixed environment, any in
	 * CI): recorded on it, so the sweep frees it once its run is gone, even
	 * when the run was killed before its teardown released it.
	 */
	throwaway?: boolean;
	/**
	 * Backend the caller resolved, so this project's own containers are not
	 * mistaken for foreign occupants. Without it every lookup asks Docker, and
	 * under Apple the port looks held by the `container` forwarder process: that
	 * reads as a conflict, shifts the offset by {@link PORT_OFFSET_STEP}, changes
	 * the config hash and recreates the container on every run.
	 */
	runtime?: ContainerRuntimeAdapter;
	getOwner?: (port: number) => PortOwner | null;
	probeNames?: readonly string[];
}

/** One block an allocation may take: its offset, and every port it holds. */
export interface BlockCandidate {
	offset: number;
	/** The config's ports at `offset`, apps' extra ports and companion ports included. */
	ports: readonly number[];
}

/**
 * The first candidate no claim and no process is in the way of, or why each
 * one is blocked, in order.
 *
 * `claims` are the other environments' claims that hold a block. `busy` says
 * why a process holds a port of the block at `offset`, or undefined when none
 * does; a claimed block or one with a port above 65535 is never probed.
 */
export function chooseBlock(
	candidates: Iterable<BlockCandidate>,
	claims: Record<string, OffsetClaim>,
	busy: (offset: number) => string | undefined,
): { offset: number } | { blocked: BlockedOffset[] } {
	const claimIndex = indexOffsetClaims(claims);
	const blocked: BlockedOffset[] = [];
	for (const { offset, ports } of candidates) {
		if (ports.some((port) => port > 65535)) {
			blocked.push({
				offset,
				problem: `offset ${offset} puts a port above 65535`,
				claimKeys: [],
				unusable: true,
			});
			continue;
		}
		const claimed = claimIndex.conflicts({ offset, ports });
		const [first] = claimed;
		if (first) {
			blocked.push({
				offset,
				problem: first.reason,
				claimKeys: claimed.map((conflict) => conflict.key),
				unusable: false,
			});
			continue;
		}
		const problem = busy(offset);
		if (!problem) return { offset };
		blocked.push({ offset, problem, claimKeys: [], unusable: true });
	}
	return { blocked };
}

/** Throw `message(name, port)` for the first port that is not an integer in 1..65535. */
function assertPortsInRange(
	ports: Record<string, number>,
	message: (name: string, port: number) => string,
): void {
	for (const [name, port] of Object.entries(ports)) {
		if (!Number.isInteger(port) || port < 1 || port > 65535)
			throw new Error(message(name, port));
	}
}

/** An environment's ports at any offset or slab base, and the blocks it searches. */
function portLayout(input: PortPlanInput) {
	const mode = effectivePortMode(input.portMode);
	const basePorts = buildPortMap(input.services, input.apps);
	assertPortsInRange(
		basePorts,
		(name, port) =>
			`Invalid base port for ${name}: ${port}. Expected an integer in 1..65535.`,
	);

	const slab =
		mode === "slab" ? slabSlotMap(input.services, input.apps) : undefined;
	const step = slab ? slabStride(slab.totalSlots) : PORT_OFFSET_STEP;
	const minOffset = slab ? SLAB_PORT_MIN : PORT_OFFSET_MIN;
	const withExtras = (ports: Record<string, number>) => ({
		...ports,
		...extraPortMap(input.apps, ports, basePorts, mode),
	});
	const at = (offset: number) =>
		slab
			? mapValues(slab.slots, (slot) => offset + slot)
			: shiftPorts(basePorts, offset);
	const overflows = (offset: number) =>
		Object.values(withExtras(at(offset))).some((port) => port > 65535);
	const candidate = (offset: number): BlockCandidate => {
		const ports = at(offset);
		return {
			offset,
			ports: [
				...Object.values(withExtras(ports)),
				...(input.companionPorts?.(ports) ?? []),
			],
		};
	};
	const hashed = slab
		? computeBaseSlab({
				projectPrefix: input.projectPrefix,
				worktreeName: input.worktreeName ?? null,
				suffix: input.suffix,
				worktreeIsolation: input.worktreeIsolation,
				stride: step,
			})
		: computeBaseOffset({
				projectPrefix: input.projectPrefix,
				worktreeName: input.worktreeName ?? null,
				suffix: input.suffix,
				worktreeIsolation: input.worktreeIsolation,
			});
	const maxOffset = slab
		? SLAB_PORT_MIN + (slabBucketCount(step) - 1) * step
		: maxPortOffset(Object.values(withExtras(basePorts)));
	const matchesOwnClaim = (claim: OffsetClaim): boolean => {
		if (claim.ports.length === 0) {
			return mode === "slab" ? claim.offset >= SLAB_PORT_MIN : true;
		}
		return mode === "slab" ? isSlabClaim(claim) : !isSlabClaim(claim);
	};
	return {
		mode,
		basePorts,
		withExtras,
		at,
		overflows,
		candidate,
		hashed,
		minOffset,
		maxOffset,
		step,
		matchesOwnClaim,
		claimKey: offsetClaimKey(input.root, input.suffix),
		provenance: (offset: number): "hash" | "shifted" =>
			offset === hashed ? "hash" : "shifted",
		*search(): Generator<BlockCandidate> {
			const offsets = slab
				? candidateSlabs(hashed, maxOffset, step)
				: candidateOffsets(hashed, maxOffset);
			for (const offset of offsets) yield candidate(offset);
		},
	};
}

type PortLayout = ReturnType<typeof portLayout>;

/** `BUNCARGO_PORT_OFFSET`'s block, which nothing probes or claims. */
function overridePlan(
	input: PortPlanInput,
	layout: PortLayout,
	offset: number,
): PortPlan {
	const ports = shiftPorts(layout.basePorts, offset);
	assertPortsInRange(
		{
			...ports,
			...extraPortMap(input.apps, ports, layout.basePorts, "offset"),
		},
		(name, port) =>
			`Effective port for ${name} is ${port}; BUNCARGO_PORT_OFFSET must keep every port in 1..65535.`,
	);
	return { offset, ports, provenance: "env", portMode: "offset" };
}

/** The claims that hold a block, without the asker's own (`key`). */
function otherClaims(
	claims: Record<string, OffsetClaim>,
	key: string,
): Record<string, OffsetClaim> {
	return Object.fromEntries(
		Object.entries(claims).filter(([other]) => other !== key),
	);
}

/**
 * The environment's own claim, when its block is still its to use: one that
 * holds its block always is, and one that gave it up is while no other claim
 * took it since. A live run always holds its claim, so a block two claims
 * share (a pre-lock race) still reads as the run serving it uses it.
 */
function ownClaimedOffset(
	own: OffsetClaim | undefined,
	layout: PortLayout,
	others: Record<string, OffsetClaim>,
): number | undefined {
	if (!own || !layout.matchesOwnClaim(own)) return undefined;
	if (offsetClaimHoldsBlock(own)) return own.offset;
	return offsetClaimConflict(others, layout.candidate(own.offset)) === undefined
		? own.offset
		: undefined;
}

/**
 * The ports an environment uses, probing nothing and writing nothing: its own
 * claim's block, or the first block no claim holds.
 *
 * A read wants the ports this environment *uses*. Probing there reallocates
 * around the environment's own running services and answers with a port
 * nothing is listening on, so `getEnvVar` reads.
 */
export function readPortPlan(input: PortPlanInput): PortPlan {
	const layout = portLayout(input);
	const envOffset = portOffsetOverride();
	if (envOffset !== undefined) return overridePlan(input, layout, envOffset);

	const existing = readOffsetClaims();
	const others = otherClaims(heldOffsetClaims(existing), layout.claimKey);
	const own = ownClaimedOffset(existing[layout.claimKey], layout, others);
	if (own !== undefined) return claimPlan(layout, own);

	const choice = chooseBlock(layout.search(), others, () => undefined);
	// Every block is someone else's: answer where the hash puts it, and say
	// it is not this checkout's. `status`, `env`, `url` and `ports` must work
	// in exactly the state they are needed to get out of, and `ports pin`
	// with them.
	if (!("offset" in choice))
		return {
			offset: layout.hashed,
			ports: layout.at(layout.hashed),
			provenance: "unallocated",
			portMode: layout.mode,
		};
	return {
		offset: choice.offset,
		ports: layout.at(choice.offset),
		provenance: layout.provenance(choice.offset),
		portMode: layout.mode,
	};
}

/** The claim's block, with the config's current ports. */
function claimPlan(layout: PortLayout, offset: number): PortPlan {
	if (layout.overflows(offset)) {
		throw new Error(
			`The claimed offset ${offset} cannot accommodate this config; run dev to move the checkout's block.`,
		);
	}

	return {
		offset,
		ports: layout.at(offset),
		provenance: "claim",
		portMode: layout.mode,
	};
}

/**
 * The block a run takes: its own claim's, or the first free one from the
 * hash. Probes for processes on the ports, and with `claim` claims the block
 * under the claims lock, which it holds from reading the other claims to
 * writing its own: two runs starting together would otherwise pick the same.
 *
 * Throws {@link PortBlockExhaustedError} when a claiming run finds every
 * block taken; a dry run answers `unallocated` then, as a read does.
 */
export function allocatePortBlock(input: AllocatePortBlockInput): PortPlan {
	const layout = portLayout(input);
	// One reading of the machine for every port this allocator may look at:
	// probing per port costs an `lsof` and a `docker ps` each, on the first
	// thing a dev run does. It is taken before the claims lock: a slow runtime
	// would otherwise hold every other checkout's allocation past the lock's
	// timeout.
	const getOwner =
		portOffsetOverride() !== undefined
			? () => null
			: (input.getOwner ??
				withBindProbe(snapshotOwnerLookup(layout.at(layout.hashed))));
	const allocate = () => allocateBlock(input, layout, getOwner);
	return input.claim ? withOffsetClaimsLock(allocate) : allocate();
}

function allocateBlock(
	input: AllocatePortBlockInput,
	layout: PortLayout,
	getOwner: (port: number) => PortOwner | null,
): PortPlan {
	const { projectName, root, suffix, claim, runtime } = input;
	const runtimeName = runtime?.name;

	// Claims of checkouts that still exist. Under `claim`, read once strictly
	// under the lock and reuse the map when writing the claim back.
	const allClaims = claim
		? readAllOffsetClaims({ strict: true })
		: readAllOffsetClaims();
	const existingClaims = existingCheckoutClaims(allClaims);
	if (claim && (input.worktreeIsolation ?? true)) {
		const refused = sharedProjectNameRefusal(existingClaims, {
			root,
			projectName,
		});
		if (refused) throw new Error(refused);
	}

	const envOffset = portOffsetOverride();
	if (envOffset !== undefined) return overridePlan(input, layout, envOffset);

	// Other claims are skipped whether or not their runs are running; only a
	// claiming run writes its own.
	const claims = heldOffsetClaims(existingClaims);
	const others = otherClaims(claims, layout.claimKey);
	const conflictAt = (offset: number) =>
		findForeignConflict(
			probedPorts(layout.withExtras(layout.at(offset)), input.probeNames),
			{ root, projectName, runtime: runtimeName, getOwner },
		);
	const busy = (offset: number) => {
		const conflict = conflictAt(offset);
		return conflict
			? describePortConflict(conflict.port, conflict.owner, runtimeName, {
					root,
					projectPrefix: input.projectPrefix,
				})
			: undefined;
	};
	const settle = (offset: number, provenance: PortOffsetProvenance) => {
		if (claim)
			claimOffset({
				root,
				offset,
				ports: layout.candidate(offset).ports,
				projectName,
				suffix,
				throwaway: input.throwaway,
				mode: layout.mode,
				existingClaims: allClaims,
			});
		return {
			offset,
			ports: layout.at(offset),
			provenance,
			portMode: layout.mode,
		};
	};

	// The claim's offset, applied to whatever ports the config has now: an
	// added service keeps the block. One that gave its block up takes it back
	// when it is still free. Claims from another portMode trigger a guarded
	// transition so mode switches never orphan an active run on the old block.
	const own = existingClaims[layout.claimKey];
	const usableOwn = own && layout.matchesOwnClaim(own) ? own : undefined;
	const previousMode: PortAllocationMode | undefined =
		own && !usableOwn ? (isSlabClaim(own) ? "slab" : "offset") : undefined;
	const modeTransition =
		own && previousMode ? { previousMode, claim: own } : undefined;
	if (claim && modeTransition && offsetClaimHoldsBlock(modeTransition.claim)) {
		for (const port of modeTransition.claim.ports) {
			const owner = getOwner(port);
			if (!owner) continue;
			const action = classifyPortOccupant(owner, {
				root,
				projectName,
				runtime: runtimeName,
			});
			if (action === "reuse" || action === "kill") {
				const holder = describePortConflict(port, owner, runtimeName, {
					root,
					projectPrefix: input.projectPrefix,
				});
				throw new Error(
					`Cannot switch portMode from "${modeTransition.previousMode}" to "${layout.mode}" while this checkout is still running on its old port block (${holder}). Stop it first with \`${cliName()} stop\` (or \`${cliName()} dev --down\`).`,
				);
			}
		}
	}
	let ignored: string | undefined;
	if (usableOwn) {
		const choice = chooseBlock(
			[layout.candidate(usableOwn.offset)],
			others,
			busy,
		);
		if ("offset" in choice) return settle(choice.offset, "claim");
		const [blocked] = choice.blocked;
		ignored = blocked?.problem;
		// A partial start must not move the block: the containers and apps it
		// did not select still publish the claimed ports.
		const partial =
			input.probeNames &&
			Object.keys(layout.basePorts).some(
				(name) => !input.probeNames?.includes(name),
			);
		if (
			blocked &&
			partial &&
			!layout.overflows(usableOwn.offset) &&
			offsetClaimHoldsBlock(usableOwn)
		) {
			const nextStep =
				blocked.claimKeys.length > 0
					? "Start the full environment to move this checkout's shared port block."
					: "Stop that port's owner, or start the full environment to reconcile its shared port block.";
			throw new Error(
				`Selected app ports conflict with the claimed allocation: ${blocked.problem}. ${nextStep}`,
			);
		}
	}

	const choice = chooseBlock(layout.search(), others, busy);
	if ("offset" in choice) {
		if (claim && modeTransition && !modeTransition.claim.throwaway) {
			const oldLabel =
				modeTransition.previousMode === "slab"
					? `slab ${modeTransition.claim.offset}`
					: `offset ${modeTransition.claim.offset}`;
			const newLabel =
				layout.mode === "slab"
					? `slab ${choice.offset}`
					: `offset ${choice.offset}`;
			console.warn(
				formatWarn(
					`Switching port allocation from "${modeTransition.previousMode}" (${oldLabel}) to "${layout.mode}" (${newLabel}); checkout ports and URLs have moved.`,
				),
			);
		} else if (
			// Moving off a developer's block changes every URL of the checkout:
			// say why. A throwaway environment's ports are nobody's bookmark.
			usableOwn &&
			ignored &&
			!usableOwn.throwaway &&
			usableOwn.offset !== choice.offset
		)
			console.warn(
				formatWarn(
					`Offset ${usableOwn.offset} not used: ${ignored}. Using offset ${choice.offset}.`,
				),
			);
		return settle(choice.offset, layout.provenance(choice.offset));
	}

	if (!claim)
		return {
			offset: layout.hashed,
			ports: layout.at(layout.hashed),
			provenance: "unallocated",
			portMode: layout.mode,
		};

	// Only now, with nothing free, does a claimed block pay for a probe: one a
	// process holds stays taken when its claim goes, so it is not worth
	// reclaiming.
	for (const block of choice.blocked)
		if (!block.unusable && conflictAt(block.offset)) block.unusable = true;
	throw new PortBlockExhaustedError({
		root,
		range: {
			min: layout.minOffset,
			max: layout.maxOffset,
			hashed: layout.hashed,
		},
		blocked: choice.blocked,
		claims,
		pinnable: pinnableOffsetAbove(layout.maxOffset, layout.step, (offset) => {
			const block = layout.candidate(offset);
			return block.ports.some((port) => port > 65535)
				? "overflow"
				: offsetClaimConflict(others, block);
		}),
	});
}

/** The ports a probe looks at: all of them, or only the selected apps' and services'. */
function probedPorts(
	ports: Record<string, number>,
	probeNames: readonly string[] | undefined,
): Record<string, number> {
	return probeNames
		? Object.fromEntries(
				Object.entries(ports).filter(([name]) =>
					probeNames.includes(portOwnerName(name)),
				),
			)
		: ports;
}

/**
 * Why `root` may not claim under `projectName`, or undefined when it may:
 * another existing checkout's claim carries the name, so both would run one
 * stack, sharing containers and the database, and one's teardown takes the
 * other's down. A run and `ports pin` both ask it under the claims lock.
 */
function sharedProjectNameRefusal(
	claims: Record<string, OffsetClaim>,
	input: { root: string; projectName: string },
): string | undefined {
	const { root, projectName } = input;
	const claimant = projectNameClaimant(claims, input);
	if (!claimant) return undefined;
	const worktree = enclosingWorktreeName(root);
	const below = worktree
		? ` ${root} is below the top of Git worktree ${worktree}, so the worktree's name is not in its project name: derive projectPrefix from the worktree.`
		: "";
	return `${root} would run under Compose project ${projectName}, which ${claimant.holder} already uses: they would share containers and volumes, the database included. Give one of them its own projectPrefix in dev.config.ts (it may be computed, e.g. from the CI runner's name) or a directory with another name. If you change the other one, start it once so it records its new name, or delete it if it is no longer used. If it no longer runs under this name (its claim is from an older config), release the claim: \`buncargo ports release --root ${claimant.root}\`.${below}`;
}

/**
 * The first offset above the searched range whose block no claim touches, or
 * undefined when every one up to 65535 is taken. Its ports are in the
 * ephemeral range on Linux, which is why the search stops below it; pinned
 * by hand, it is a way out, not a default.
 */
function pinnableOffsetAbove(
	max: number,
	step: number,
	problemAt: (offset: number) => string | undefined,
): number | undefined {
	for (let offset = max + step; ; offset += step) {
		const problem = problemAt(offset);
		if (problem === "overflow") return undefined;
		if (!problem) return offset;
	}
}

/** What `buncargo ports pin` did: the block's ports, or why it is not free. */
export type PinResult =
	{ pinned: Record<string, number> } | { refused: string; claimed: boolean };

/**
 * `buncargo ports pin`: move `root` to the block at `offset` and keep it there.
 *
 * Every port is probed first, outside the claims lock: binding each one takes
 * a while, and every other checkout's allocation waits on that lock. The
 * claims are read again under the lock before the claim is written, so a
 * checkout that claimed the block in the meantime keeps it.
 */
export function pinOffset(
	input: PortPlanInput & {
		offset: number;
		runtime?: ContainerRuntimeName;
		getOwner: (port: number) => PortOwner | null;
	},
): PinResult {
	const { root, projectName, offset, runtime } = input;
	const layout = portLayout(input);
	const ports = layout.at(offset);
	const block = layout.candidate(offset);
	// A claim under a name another checkout holds would only make the next
	// run refuse.
	const claimedBy = (): PinResult | undefined => {
		const claims = readOffsetClaims();
		const shared =
			input.worktreeIsolation === false
				? undefined
				: sharedProjectNameRefusal(claims, { root, projectName });
		if (shared) return { refused: shared, claimed: false };
		const claimed = offsetClaimConflict(heldOffsetClaims(claims), block, root);
		return claimed
			? { refused: `Offset ${offset} is not free: ${claimed}.`, claimed: true }
			: undefined;
	};

	const claimed = claimedBy();
	if (claimed) return claimed;
	const probed = layout.withExtras(ports);
	const overflow = Object.values(probed).find((port) => port > 65535);
	if (overflow !== undefined)
		return {
			refused: `Offset ${offset} puts port ${overflow} above 65535.`,
			claimed: false,
		};
	const conflict = findForeignConflict(probed, {
		root,
		projectName,
		runtime,
		getOwner: input.getOwner,
	});
	if (conflict) {
		const holder = describePortConflict(conflict.port, conflict.owner, runtime);
		return {
			refused: `Offset ${offset} is not free: ${holder}.`,
			claimed: false,
		};
	}

	return withOffsetClaimsLock((): PinResult => {
		const claimedMeanwhile = claimedBy();
		if (claimedMeanwhile) return claimedMeanwhile;
		claimOffset({
			root,
			offset,
			ports: block.ports,
			projectName,
			mode: layout.mode,
		});
		return { pinned: ports };
	});
}
