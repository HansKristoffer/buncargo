/**
 * The sweep: remove every container stack nobody owns any more.
 *
 * Containers carry their project and checkout as labels, and every run that
 * owns containers has an entry in `~/.buncargo/runs.json`. Comparing the two
 * answers "is anyone using this?" for the whole machine from one listing and
 * one file, which is what lets the watchdog be a single process rather than
 * one per project, and what lets `ls` and `doctor` clean up after a watchdog
 * that was killed.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute } from "node:path";
import { getErrorMessage, once, typedSwitch } from "hanzio";
import {
	type CheckoutPresence,
	checkoutDeleted,
	checkoutPresence,
} from "../core/checkout-presence";
import { FileLockTimeoutError } from "../core/file-lock";
import {
	type ProxyActivity,
	readProxyActivity,
} from "../core/hosts/proxy-activity";
import { loadHostRoutes, withdrawHostRoutes } from "../core/hosts/registry";
import {
	dropDeletedOffsetClaims,
	markDeletedOffsetClaims,
	markOffsetClaimsReclaimed,
	type OffsetClaim,
	offsetClaimHoldsBlock,
	RECLAIM_MIN_IDLE_MS,
	readAllOffsetClaims,
	releaseSuffixedClaimsOf,
	retireOffsetClaimsIfUnchanged,
} from "../core/offset-claims";
import { execAsync } from "../core/process/exec";
import {
	type RemovalActor,
	type RemovalOwner,
	recordEvents,
	removalActor,
	removalOwner,
} from "../core/removal-log";
import { lastCheckoutCommandAt } from "../core/run-activity";
import {
	clearRunStacks,
	findCheckoutRuns,
	type HoldExpiry,
	holdExpiry,
	markOwnersLost,
	newestLifecycleFirst,
	ownerChange,
	type RunEntry,
	type RunStackEntry,
	readAllRuns,
	readRunsAndLiveness,
	recordedContainerRuntimes,
	retireRuns,
	runLivenessAsync,
} from "../core/run-registry";
import { pruneDeletedCheckoutVolumes } from "../core/runtime-flags";
import { lookupOnPath } from "../core/tool-binary";
import {
	DELETED_CHECKOUT_SETTLE_MS,
	DETACHED_IDLE_LIMIT_MS,
	WATCHDOG_OWNER_DEAD_GRACE_MS,
} from "../core/watchdog-constants";
import type {
	BuncargoContainer,
	BuncargoVolume,
	ContainerRuntimeName,
} from "../types";
import {
	isContainerLive,
	keepsUnownedStack,
	parseContainerState,
} from "./container-state";
import { listVolumesOf, readRuntimes } from "./containers";
import { type StackId, sameStack } from "./foreign-stack";
import {
	type ContainerGroup,
	groupBuncargoContainers,
	manualDownCommand,
} from "./inventory";
import { withProjectLifecycleLock } from "./project-lock";
import {
	claimedCheckouts,
	claimedStack,
	removeVolumesOf,
	volumeStateOf,
} from "./prune";
import {
	containerRuntimeCandidates,
	getContainerRuntimeAdapter,
} from "./resolve";
import type { ContainerRuntimeAdapter } from "./types";
import { decideVolume, wholeSeconds } from "./volume-decision";

export interface SweepInput {
	/** This user's state names the stack ({@link isKnownStack}); nothing else is ours to remove. */
	known: boolean;
	/**
	 * Whether the checkout the containers were started from is still there.
	 * Only `deleted` (confirmed missing) condemns a stack; `unknown`, a path
	 * this user cannot read, counts as there.
	 */
	checkout: CheckoutPresence;
	/**
	 * At least one container keeps the stack up ({@link keepsUnownedStack}):
	 * live, and not only restarting.
	 */
	anyRunning: boolean;
	/** The run that owns them, or null when nothing on disk claims them. */
	run: RunEntry | null;
	ownerAlive: boolean;
	/**
	 * When the stack's checkout was last used ({@link stackLastActivityAt}).
	 * Used only when no `runs.json` entry owns a running known stack.
	 */
	lastActivityAt?: number;
	now: number;
}

export type SweepVerdict =
	| { kind: "keep" }
	| { kind: "down"; reason: string }
	/** Not this user's to remove; reported and left alone. */
	| { kind: "foreign"; reason: string };

/**
 * Whether a stack should be removed. Pure, so the policy is tested without
 * containers or minutes of waiting.
 */
export function decideSweep(
	input: SweepInput,
	limits: { ownerDeadGraceMs: number; unownedIdleLimitMs: number } = {
		ownerDeadGraceMs: WATCHDOG_OWNER_DEAD_GRACE_MS,
		unownedIdleLimitMs: DETACHED_IDLE_LIMIT_MS,
	},
): SweepVerdict {
	const { known, checkout, anyRunning, run, ownerAlive, now } = input;
	if (!known) return { kind: "foreign", reason: foreignReason(input) };
	// A live owner keeps its stack whatever the checkout looks like: a run
	// between `start()` and `startServers()` is using these containers.
	if (ownerAlive) return { kind: "keep" };
	if (checkout === "deleted") {
		return { kind: "down", reason: "checkout deleted" };
	}
	if (!anyRunning) return { kind: "down", reason: "stopped with no owner" };
	// Running, known by its port claim, and nothing in `runs.json`: a detached
	// stack that outlived the registry (crash, upgrade, or recovery). An
	// unreadable (`unknown`) checkout is never touched.
	if (!run) {
		const { lastActivityAt } = input;
		const hasActivity =
			lastActivityAt !== undefined && !Number.isNaN(lastActivityAt);
		if (
			checkout === "present" &&
			hasActivity &&
			now - lastActivityAt >= limits.unownedIdleLimitMs
		) {
			return {
				kind: "down",
				reason: `no run in runs.json and idle for ${wholeSeconds(now - lastActivityAt)}`,
			};
		}
		return { kind: "keep" };
	}

	// A hold of the checkout keeps the stack however the run ended:
	// `--keep-containers`, a one-shot mode, or a script that brought a stack
	// up and exited, which to the sweep looks exactly like a crash. An owner
	// gone but not yet stamped lost was only just noticed.
	const expiry = holdExpiry(run, limits.ownerDeadGraceMs);
	if (!expiry) return { kind: "keep" };
	const endedFor = now - expiry.endedAt;
	if (endedFor < expiry.holdMs) return { kind: "keep" };
	return { kind: "down", reason: expiryReason(expiry, wholeSeconds(endedFor)) };
}

function expiryReason(expiry: HoldExpiry, endedFor: string): string {
	if (expiry.inherited) return `ended ${endedFor} ago, past the hold it reused`;
	return typedSwitch(expiry.ended, {
		released: () => `released ${endedFor} ago`,
		lost: () => `owner gone for ${endedFor}`,
	});
}

/** Why a stack nobody here knows is still worth a look. */
function foreignReason({
	checkout,
	anyRunning,
}: Pick<SweepInput, "checkout" | "anyRunning">): string {
	return typedSwitch(checkout, {
		unknown: () => "this user cannot read its checkout",
		deleted: () => "its checkout was deleted",
		present: () => (anyRunning ? "it is running" : "it is stopped"),
	});
}

/** The port claims that name a stack. */
function claimsOf(
	stack: StackId,
	claims: Record<string, OffsetClaim>,
): OffsetClaim[] {
	return Object.entries(claims)
		.filter(([key, claim]) => sameStack(claimedStack(key, claim), stack))
		.map(([, claim]) => claim);
}

/**
 * Whether this user's own state names a stack: a run in `runs.json` (any
 * session, live or not) or a port claim in `offsets.json` with its project
 * and checkout.
 *
 * Only such a stack may be removed. Several users can share one container
 * daemon, and a stack another user's buncargo started is listed here with
 * none of its runs: to this user it looks unowned, and its checkout,
 * under a home this user cannot read, looks deleted.
 */
export function isKnownStack(
	stack: StackId,
	runs: readonly StackId[],
	claims: Record<string, OffsetClaim>,
): boolean {
	return (
		runs.some((run) => sameStack(run, stack)) ||
		claimsOf(stack, claims).length > 0
	);
}

/** A stack the sweep found and left alone because this user's state does not name it. */
export interface ForeignStack extends StackId {
	runtime: ContainerRuntimeName;
	reason: string;
	/** What removes it by hand, if it really is orphaned. Keeps its volumes. */
	command: string;
}

export interface SweptStack extends StackId {
	/** The container runtime, or the integration stack's name (`supabase`). */
	runtime: ContainerRuntimeName | string;
	reason: string;
	/** The run the removal was decided against, when one is on record. */
	owner?: RemovalOwner;
	/** Set when volumes were removed rather than containers. */
	volumes?: string[];
}

export interface SweepResult {
	swept: SweptStack[];
	failed: { projectName: string; root: string; error: string }[];
	/** Buncargo containers found before sweeping, on every runtime that answered. */
	containers: number;
	/** Runs still alive, so the watchdog knows whether it has anything to watch. */
	liveRuns: number;
	/** Runs whose integration stacks are still recorded, so still to be stopped. */
	pendingStacks: number;
	/** The runtimes whose listing succeeded; an empty list means none is up. */
	answered: ContainerRuntimeName[];
	/** Stacks still standing afterwards, so a caller need not list again. */
	remaining: ContainerGroup[];
	/**
	 * Stacks this user's state does not name, so not this sweep's to remove:
	 * another user's buncargo on a shared daemon, or state that was wiped.
	 * Also in `remaining`.
	 */
	foreign: ForeignStack[];
	/** The registry as the sweep read it, and which of its sessions are live. */
	runs: RunEntry[];
	liveSessions: ReadonlySet<string>;
	/** The entries this pass retired: one that changed since it read them is kept. */
	retired: RunEntry[];
}

/**
 * When a known stack with no `runs.json` entry was last used: the newest of
 * its matching port claim's `usedAt`, the last buncargo command in its
 * checkout, and the last proxied request. Undefined when none is on record.
 */
export function stackLastActivityAt(
	stack: StackId,
	claims: Record<string, OffsetClaim>,
	proxy: ProxyActivity | undefined,
	commandAt: number | undefined,
): number | undefined {
	const claimTimes = claimsOf(stack, claims).map((claim) =>
		Date.parse(claim.usedAt),
	);
	const times = [...claimTimes, commandAt, proxy?.get(stack.root)].filter(
		(time): time is number => time !== undefined && !Number.isNaN(time),
	);
	return times.length > 0 ? Math.max(...times) : undefined;
}

export interface SweepOptions {
	/** The project the caller itself is running; never touched. */
	except?: StackId;
	/** Defaults to every backend, unprobed: a failed listing is the probe. */
	runtimes?: ContainerRuntimeAdapter[];
	now?: number;
	/** Who is sweeping, for the removal log; defaults to this process's command. */
	actor?: RemovalActor;
	/**
	 * How long a running known stack with no `runs.json` entry must be idle
	 * before it is torn down. Defaults to {@link DETACHED_IDLE_LIMIT_MS}.
	 */
	unownedIdleLimitMs?: number;
}

function hasRecordedStacks(run: RunEntry): boolean {
	return (run.stacks?.length ?? 0) > 0;
}

/** The run that owns a stack: a live session if there is one, else the one that ended last. */
export function runFor(
	stack: StackId,
	runs: readonly RunEntry[],
	alive: (run: RunEntry) => boolean,
): RunEntry | null {
	const candidates = runs
		.filter((run) => sameStack(run, stack))
		.sort(newestLifecycleFirst);
	// A live owner speaks for the stack even when a released entry is newer:
	// a second session in the same checkout keeps the containers alive.
	return candidates.find(alive) ?? candidates[0] ?? null;
}

/**
 * The sweep's verdict on one container stack, from what the caller read: the
 * sweep from fresh reads under the stack's lock, `gc --dry-run` from its one
 * snapshot. `lastActivityAt` is read only for a stack no run owns.
 */
export function stackVerdict(
	group: ContainerGroup,
	owner: RunEntry | null,
	read: {
		alive: (run: RunEntry) => boolean;
		claims: Record<string, OffsetClaim>;
		checkout: CheckoutPresence;
		lastActivityAt: () => number | undefined;
		now: number;
		unownedIdleLimitMs: number;
	},
): SweepVerdict {
	return decideSweep(
		{
			// `runFor` finds an owner exactly when a run on record names the stack.
			known: owner !== null || isKnownStack(group, [], read.claims),
			checkout: read.checkout,
			anyRunning: group.containers.some((container) =>
				keepsUnownedStack(parseContainerState(container.state)),
			),
			run: owner,
			ownerAlive: owner !== null && read.alive(owner),
			lastActivityAt: owner === null ? read.lastActivityAt() : undefined,
			now: read.now,
		},
		{
			ownerDeadGraceMs: WATCHDOG_OWNER_DEAD_GRACE_MS,
			unownedIdleLimitMs: read.unownedIdleLimitMs,
		},
	);
}

/**
 * The verdict on a run's recorded integration stacks (the Supabase CLI's),
 * and the run it was decided against. Recorded by a run of this user's, so
 * known by definition, and counted as running: no listing finds them. The
 * newest entry speaks for the checkout, as it does for containers.
 */
export function integrationStackVerdict(
	run: RunEntry,
	runs: readonly RunEntry[],
	read: {
		alive: (run: RunEntry) => boolean;
		checkout: CheckoutPresence;
		now: number;
	},
): { owner: RunEntry | null; verdict: SweepVerdict } {
	const owner = runFor(run, runs, read.alive);
	return {
		owner,
		verdict: decideSweep({
			known: true,
			checkout: read.checkout,
			anyRunning: true,
			run: owner,
			ownerAlive: owner !== null && read.alive(owner),
			now: read.now,
		}),
	};
}

/** The adapter to tear a group down with: the one that listed it, or the pinned binary. */
function adapterFor(
	group: ContainerGroup,
	runtimes: ContainerRuntimeAdapter[],
	run: RunEntry | null,
): ContainerRuntimeAdapter {
	const pinned = run?.services.find(
		({ container }) => container?.runtime === group.runtime && container.binary,
	)?.container?.binary;
	if (pinned) {
		return getContainerRuntimeAdapter(group.runtime, { binary: pinned });
	}

	return (
		runtimes.find((runtime) => runtime.name === group.runtime) ??
		getContainerRuntimeAdapter(group.runtime)
	);
}

/** What one pass read, and where it says what it did. */
interface SweepPass {
	runtimes: ContainerRuntimeAdapter[];
	runs: RunEntry[];
	alive: (run: RunEntry) => boolean;
	claims: Record<string, OffsetClaim>;
	now: number;
	unownedIdleLimitMs: number;
	proxyActivity: () => ProxyActivity | undefined;
	/** Who removes. Asked on the first removal: naming it forks a `ps`. */
	actor: () => RemovalActor;
	result: SweepResult;
}

/**
 * Tear down every unowned stack, then retire the entries left with nothing.
 *
 * Throws when the registry cannot be read. Nothing has been touched by then,
 * and guessing would be worse than stopping: with no registry every stack on
 * the machine looks unowned. The caller decides what a failed pass means; the
 * watchdog retries on its next tick.
 *
 * Each group is decided under its own project lock, so a run that is starting
 * holds the sweep off, and a lock that is busy simply means "someone is
 * working here": skip it this pass.
 */
export async function sweepOrphanedContainers(
	options: SweepOptions = {},
): Promise<SweepResult> {
	const runtimes = options.runtimes ?? containerRuntimeCandidates();
	// A runtime that fails to list is not up, or not installed: it has
	// nothing for us this pass.
	const reading = await readRuntimes(runtimes);
	const answered = reading.answered.map((runtime) => runtime.name);

	// Shared with the rest of a doctor run; read afresh anywhere else.
	const { runs, alive } = await readRunsAndLiveness();
	const now = options.now ?? Date.now();
	const groups = groupBuncargoContainers(reading.containers);
	const owned = groups.map((group) => ({
		group,
		owner: runFor(group, runs, alive),
	}));
	const stackRuns = runs.filter(hasRecordedStacks);
	const live = runs.filter(alive);

	const result: SweepResult = {
		swept: [],
		failed: [],
		containers: reading.containers.length,
		liveRuns: live.length,
		pendingStacks: 0,
		answered,
		remaining: [],
		foreign: [],
		runs,
		liveSessions: new Set(live.map((run) => run.sessionId)),
		retired: [],
	};
	const pass: SweepPass = {
		runtimes,
		runs,
		alive,
		claims: readAllOffsetClaims(),
		now,
		unownedIdleLimitMs: options.unownedIdleLimitMs ?? DETACHED_IDLE_LIMIT_MS,
		proxyActivity: once(() => readProxyActivity(now)),
		actor: once(() => options.actor ?? removalActor()),
		result,
	};
	await stampLostOwners(pass, [
		...owned.map(({ owner }) => owner),
		...stackRuns,
	]);

	const { except } = options;
	const isExcepted = (stack: StackId) =>
		except !== undefined && sameStack(except, stack);

	for (const { group, owner } of owned) {
		const removed =
			!isExcepted(group) && (await sweepGroup(pass, group, owner));
		if (!removed) result.remaining.push(group);
	}

	for (const run of stackRuns) {
		if (!isExcepted(run)) await sweepStacks(pass, run);
	}
	// sweepStacks clears `stacks` on the runs it brought down.
	result.pendingStacks = stackRuns.filter(hasRecordedStacks).length;

	// A busy claims file: what these would settle is still there next pass.
	const unlessBusy = (error: unknown) => {
		if (!(error instanceof FileLockTimeoutError)) throw error;
	};
	await settleDeletedCheckouts({
		runtimes: reading.answered,
		runs,
		stacks: result.remaining,
		containers: result.remaining.flatMap((group) => group.containers),
		result,
		now,
		actor: pass.actor,
	}).catch(unlessBusy);

	const finished = finishedRuns(runs, groups, answered, alive);
	await settleThrowawayClaims({
		runtimes: reading.answered,
		runs,
		finished,
		// The caller's own project counts as standing, containers or not.
		standing: except ? [...result.remaining, except] : result.remaining,
		now,
	}).catch(unlessBusy);

	// A busy registry: these are still finished next pass.
	result.retired = await retireRuns(finished).catch(() => []);
	return result;
}

/**
 * Free the blocks of throwaway runs that left nothing, and retire the
 * throwaway claims nothing of whose project is left
 * ({@link throwawayClaimsDue}). A throwaway run claims under a new suffix
 * every time (`ci-<id>`), so a claim kept for good would fill `offsets.json`.
 */
async function settleThrowawayClaims(input: {
	runtimes: readonly ContainerRuntimeAdapter[];
	runs: readonly RunEntry[];
	finished: readonly RunEntry[];
	standing: readonly StackId[];
	now: number;
}): Promise<void> {
	const { runtimes, now } = input;
	const { abandoned, spent } = throwawayClaimsDue({
		...input,
		claims: readAllOffsetClaims(),
		runtimeAnswered: runtimes.length > 0,
	});
	await markOffsetClaimsReclaimed(abandoned, new Date(now).toISOString());

	// Volumes are listed only when a claim could be retired, and only from
	// runtimes that answered: from one that is down, no volume means nothing.
	if (runtimes.length === 0 || Object.keys(spent).length === 0) return;

	let volumes: BuncargoVolume[];
	try {
		volumes = await listVolumesOf(runtimes);
	} catch {
		// A runtime that cannot list its volumes may hold the project's.
		return;
	}
	const volumeProjects = new Set(volumes.map((volume) => volume.project));
	await retireOffsetClaimsIfUnchanged(
		Object.fromEntries(
			Object.entries(spent).filter(
				([, claim]) => !volumeProjects.has(claim.projectName),
			),
		),
	);
}

/**
 * The throwaway claims (a CI dev run's, a suffixed environment's) of existing
 * checkouts with no container left standing, by what is due:
 *
 * - `abandoned` still hold a block their run left behind: every run of the
 *   environment on record is retired by this pass. A run killed before its
 *   teardown gave up the block would otherwise keep it until the range
 *   filled: a CI runner's directory never goes, and an app-only run has no
 *   stack whose removal releases it.
 * - `spent` gave up their block and have no run on record. Until their project
 *   has no volume either, the claim is the record that those volumes are this
 *   checkout's, which the sweep needs once the checkout is deleted
 *   ({@link settleDeletedCheckouts}).
 *
 * A claim used after its run started is a new job's, which allocates before it
 * publishes its run. With no run on record nothing dates the claim, so one
 * used within {@link RECLAIM_MIN_IDLE_MS} is taken for such a job's, and stays,
 * as does every one while no runtime answers to say no container is left.
 */
function throwawayClaimsDue(input: {
	claims: Record<string, OffsetClaim>;
	runs: readonly RunEntry[];
	finished: readonly RunEntry[];
	standing: readonly StackId[];
	runtimeAnswered: boolean;
	now: number;
}) {
	const abandoned: Record<string, OffsetClaim> = {};
	const spent: Record<string, OffsetClaim> = {};

	for (const [key, claim] of Object.entries(input.claims)) {
		const stack = claimedStack(key, claim);
		const isLeftover =
			claim.throwaway === true &&
			!input.standing.some((other) => sameStack(other, stack)) &&
			!checkoutDeleted(stack.root);
		if (!isLeftover) continue;

		const runs = input.runs
			.filter((run) => sameStack(run, stack))
			.sort(newestLifecycleFirst);
		const [newest] = runs;
		if (!offsetClaimHoldsBlock(claim)) {
			if (!newest) spent[key] = claim;
			continue;
		}

		const idleFor = input.now - Date.parse(claim.usedAt);
		const isAbandoned = newest
			? runs.every((run) => input.finished.includes(run)) &&
				claim.usedAt <= newest.startedAt
			: input.runtimeAnswered && idleFor >= RECLAIM_MIN_IDLE_MS;
		if (isAbandoned) abandoned[key] = claim;
	}

	return { abandoned, spent };
}

/**
 * Run a run's recorded stack `down` commands in order, each once the one
 * before it has succeeded.
 *
 * From the checkout, or from home once the checkout is gone: a deleted
 * worktree's stack must still come down.
 */
export async function runStackDowns(
	run: Pick<RunEntry, "root" | "stacks">,
	onDown: (stack: RunStackEntry) => void | Promise<void> = () => {},
	runtimes: readonly ContainerRuntimeAdapter[] = [],
): Promise<void> {
	const cwd = existsSync(run.root) ? run.root : homedir();
	for (const stack of run.stacks ?? []) {
		const down = runnableDown(stack.down);
		if (down) {
			await execAsync(down, cwd, {}, { timeoutMs: 120_000 });
		} else {
			await stopStackByLabel(stack, runtimes);
		}
		await onDown(stack);
	}
}

/**
 * The recorded `down`, or the same command from `PATH` when its binary was
 * an absolute path that is gone: the CLI in a deleted checkout's
 * `node_modules`. Undefined when neither exists.
 */
function runnableDown(argv: readonly string[]): readonly string[] | undefined {
	const [bin, ...rest] = argv;
	if (bin === undefined || !isAbsolute(bin) || existsSync(bin)) return argv;
	const found = lookupOnPath(basename(bin));
	return found ? [found, ...rest] : undefined;
}

/**
 * Stop a stack whose CLI cannot run, by the Compose project label its
 * containers carry. Stopped, not removed, so volumes and data stay. On a
 * runtime that records Compose projects: the integration CLIs run their
 * stacks on Docker.
 */
async function stopStackByLabel(
	stack: RunStackEntry,
	runtimes: readonly ContainerRuntimeAdapter[],
): Promise<void> {
	const compose =
		runtimes.find((runtime) => runtime.capabilities.composeProjectResources) ??
		getContainerRuntimeAdapter("docker");
	if (!stack.composeProject) {
		throw new Error(
			`${stack.name}'s stop command \`${stack.down[0]}\` is gone, and nothing records its containers' project`,
		);
	}

	const ids = (await compose.containers())
		.filter(
			({ labels, state }) =>
				labels.composeProject === stack.composeProject &&
				isContainerLive(state),
		)
		.map((container) => container.id);
	await compose.stop(ids);
}

/**
 * Withdraw a checkout's service routes, and the stopped run's own, once its
 * containers came down. Left registered, a later run that falls back to
 * `localhost:port` gets the named URLs from `getEnvVar` all the same. Not
 * while another run of the checkout is live: its routes are its own.
 *
 * Best effort: a routes file that cannot be read is reported by every path
 * that needs it, and a containers teardown must not fail on it.
 */
export async function withdrawStoppedRoutes(
	root: string,
	pid: number | undefined,
): Promise<void> {
	try {
		const routes = await loadHostRoutes();
		if (!routes.some((route) => route.root === root)) return;
		if ((await findCheckoutRuns(root)).live.length > 0) return;
		// No route records pid 0: with no owner, only the service routes go.
		await withdrawHostRoutes({ root, pid: pid ?? 0 });
	} catch {
		// The next teardown in this checkout tries again.
	}
}

/** Record a removal in the result and in the removal log. */
async function noteSwept(
	{ result, actor }: SweepPass,
	stack: SweptStack,
): Promise<void> {
	result.swept.push(stack);
	await recordEvents([
		{
			kind: "containers",
			at: new Date().toISOString(),
			...stack,
			by: actor(),
		},
	]);
}

/**
 * Run `remove` under the stack's lifecycle lock, with the runs read afresh.
 * True when it removed the stack.
 *
 * A stack condemned from the pass's snapshot is decided again there, before
 * anything is removed. The snapshot predates the lock, and a new run publishes
 * its claim before it takes the lock to reuse these containers, so without the
 * recheck a pass busy with other stacks could tear down containers a run had
 * claimed in the meantime.
 */
async function removeUnderLock(
	{ result }: SweepPass,
	{ projectName, root }: StackId,
	remove: (
		runs: RunEntry[],
		alive: (run: RunEntry) => boolean,
	) => Promise<boolean>,
): Promise<boolean> {
	try {
		return await withProjectLifecycleLock(
			projectName,
			root,
			async () => {
				const runs = await readAllRuns();
				return remove(runs, await runLivenessAsync(runs));
			},
			{ timeoutMs: 0 },
		);
	} catch (error) {
		// A run is starting or stopping there; it will be decided next pass.
		if (!(error instanceof FileLockTimeoutError)) {
			result.failed.push({ projectName, root, error: getErrorMessage(error) });
		}
		return false;
	}
}

/** Decide one stack and tear it down if it is condemned. True when removed. */
async function sweepGroup(
	pass: SweepPass,
	group: ContainerGroup,
	owner: RunEntry | null,
): Promise<boolean> {
	const { projectName, root, runtime } = group;
	const decide = (
		run: RunEntry | null,
		{ alive, claims }: Pick<SweepPass, "alive" | "claims">,
	) =>
		stackVerdict(group, run, {
			alive,
			claims,
			checkout: checkoutPresence(root),
			lastActivityAt: () =>
				stackLastActivityAt(
					group,
					claims,
					pass.proxyActivity(),
					lastCheckoutCommandAt(root),
				),
			now: pass.now,
			unownedIdleLimitMs: pass.unownedIdleLimitMs,
		});

	const verdict = decide(owner, pass);
	if (verdict.kind === "foreign") {
		const { reason } = verdict;
		const command = manualDownCommand(group);
		pass.result.foreign.push({ projectName, root, runtime, reason, command });
		return false;
	}
	if (verdict.kind !== "down") return false;

	return removeUnderLock(pass, group, async (runs, alive) => {
		const run = runFor(group, runs, alive);
		const claims = readAllOffsetClaims();
		const verdict = decide(run, { alive, claims });
		if (verdict.kind !== "down") return false;

		await adapterFor(group, pass.runtimes, run).down({
			root,
			projectName,
			verbose: false,
		});
		await noteSwept(pass, {
			projectName,
			root,
			runtime,
			reason: verdict.reason,
			owner: removalOwner(run),
		});
		await releaseSuffixedClaimsOf(group, claims, run, pass.now);
		await withdrawStoppedRoutes(root, run?.pid);
		return true;
	});
}

/**
 * Settle the port claims of deleted checkouts: drop each once nothing of its
 * project is left for `prune` to propose, and on the machine's opt-in
 * (`BUNCARGO_PRUNE_DELETED_CHECKOUTS=1`) remove the volumes {@link decideVolume}
 * proposes first.
 *
 * Works from the claims rather than from container stacks, because by the
 * time a worktree is deleted its containers are usually long gone. A
 * checkout's suffixed environments (E2E, `buncargo ci`) have claims of their
 * own, each naming its own project, and keep them after their run gave up its
 * block, so their volumes settle the same way.
 *
 * Without the opt-in a claim whose project still has volumes stays: it is the
 * only record that they were a deleted checkout's, and what lets `prune`
 * propose them.
 *
 * A claim is also what makes its checkout's stack this user's to remove
 * ({@link isKnownStack}), so it stays while `stacks` (what is still listed)
 * holds one of its project and checkout: a stack whose removal failed, or
 * whose lock was busy, would otherwise be left to nobody.
 *
 * Volumes the sweep removes need more proof than containers: the checkout
 * confirmed missing (not merely unreadable) on two passes at least
 * {@link DELETED_CHECKOUT_SETTLE_MS} apart, the first stamped on the claim. A
 * path that is briefly missing, an unmounted disk or a worktree being
 * recreated, must not cost a database.
 */
export async function settleDeletedCheckouts(input: {
	runtimes: ContainerRuntimeAdapter[];
	runs: RunEntry[];
	stacks: readonly StackId[];
	/** The containers still standing, as this pass listed them. */
	containers: readonly BuncargoContainer[];
	result: Pick<SweepResult, "failed" | "swept">;
	now: number;
	/** Who removes, for the removal log; read only when a volume goes. */
	actor: () => RemovalActor;
}) {
	const { runtimes, runs, stacks, containers, result, now, actor } = input;
	// With no runtime answering, nothing says whether its stack or its
	// volumes are left.
	if (runtimes.length === 0) return;
	const claims = Object.entries(readAllOffsetClaims()).map(([key, claim]) => ({
		...claimedStack(key, claim),
		key,
		deletedSeenAt: claim.deletedSeenAt,
	}));
	const deleted = claims.filter(
		(claim) =>
			checkoutDeleted(claim.root) &&
			!stacks.some((stack) => sameStack(stack, claim)),
	);
	// A checkout that is back starts over: its next deletion is a first sighting.
	const back = claims.filter(
		({ root, deletedSeenAt }) =>
			deletedSeenAt !== undefined && checkoutPresence(root) === "present",
	);
	await markDeletedOffsetClaims({
		seen: deleted
			.filter(({ deletedSeenAt }) => deletedSeenAt === undefined)
			.map(({ key }) => key),
		back: back.map(({ key }) => key),
		at: new Date(now).toISOString(),
	});
	if (deleted.length === 0) return;

	let volumes: BuncargoVolume[];
	try {
		volumes = await listVolumesOf(runtimes);
	} catch {
		// A runtime that cannot answer could hold the project's volumes.
		return;
	}

	const prune = pruneDeletedCheckoutVolumes();
	const state = volumeStateOf({
		containers,
		runs,
		// Read again: the first sightings were stamped just now.
		checkouts: claimedCheckouts(readAllOffsetClaims()),
		deletedFor: prune ? { ms: DELETED_CHECKOUT_SETTLE_MS, now } : undefined,
	});
	const settled: string[] = [];
	for (const { key, root, projectName } of deleted) {
		const decided = volumes
			.filter((volume) => volume.project === projectName)
			.map((volume) => ({ volume, decision: decideVolume(volume, state) }));
		// A container, a run or a recent deletion: a later pass decides.
		if (decided.some(({ decision }) => !decision.propose && decision.wait)) {
			continue;
		}
		const proposed = decided
			.filter(({ decision }) => decision.propose)
			.map(({ volume }) => volume);
		if (proposed.length === 0) {
			settled.push(key);
			continue;
		}
		if (!prune) continue;

		let refusedAny = false;
		for (const runtime of runtimes) {
			const names = proposed
				.filter((volume) => volume.runtime === runtime.name)
				.map((volume) => volume.name);
			if (names.length === 0) continue;

			const { removed, refused } = await removeVolumesOf(runtime, names, {
				projectName,
				root,
				actor,
			});
			for (const { name, error } of refused) {
				refusedAny = true;
				result.failed.push({
					projectName,
					root,
					error: `volume ${name}: ${error}`,
				});
			}

			if (removed.length > 0) {
				result.swept.push({
					projectName,
					root,
					runtime: runtime.name,
					reason: `checkout deleted, removed volumes ${removed.join(", ")}`,
					volumes: removed,
				});
			}
		}
		if (!refusedAny) settled.push(key);
	}
	await dropDeletedOffsetClaims(settled);
}

/**
 * Stop the integration stacks (the Supabase CLI's containers) a run recorded,
 * when the same policy would take its containers down.
 *
 * Those containers carry none of our labels, so no listing finds them: the
 * recorded `down` command is the only handle, and it is safe to run on a stack
 * that is already gone. So the stack counts as running, and only the hold, the
 * crash grace and a deleted checkout decide. Any live session in the checkout
 * shares the stack (it runs under the project's name) and keeps it.
 */
async function sweepStacks(pass: SweepPass, run: RunEntry): Promise<void> {
	const { projectName, root } = run;
	const decide = ({ runs, alive }: Pick<SweepPass, "runs" | "alive">) =>
		integrationStackVerdict(run, runs, {
			alive,
			checkout: checkoutPresence(root),
			now: pass.now,
		});
	if (decide(pass).verdict.kind !== "down") return;

	await removeUnderLock(pass, run, async (runs, alive) => {
		const { owner, verdict } = decide({ runs, alive });
		const stacked = runs.find((entry) => entry.sessionId === run.sessionId);
		if (verdict.kind !== "down" || !stacked?.stacks?.length) return false;

		await runStackDowns(
			stacked,
			(stack) =>
				noteSwept(pass, {
					projectName,
					root,
					runtime: stack.name,
					reason: verdict.reason,
					owner: removalOwner(owner),
				}),
			pass.runtimes,
		);
		await clearRunStacks([stacked]);
		await withdrawStoppedRoutes(root, owner?.pid);
		// Retirable this pass, like an entry whose containers are gone.
		run.stacks = undefined;
		return true;
	});
}

/**
 * Stamp the moment a stack's owner was first found gone.
 *
 * Written into the registry so the next pass counts from the same moment, and
 * onto the in-memory entry so this pass decides with it. A write that fails
 * leaves the entry unstamped, which reads as "only just noticed": the stack
 * waits a pass longer rather than coming down early.
 */
async function stampLostOwners(
	{ runs, alive, now }: SweepPass,
	owners: readonly (RunEntry | null)[],
): Promise<void> {
	const lost = [...new Set(owners)].filter(
		(run): run is RunEntry =>
			run !== null && ownerChange(run, alive(run)) === "lost",
	);
	// Found gone once, running now: that reading was wrong.
	const back = runs.filter((run) => ownerChange(run, alive(run)) === "back");
	await markOwnersLost({ lost, back, at: new Date(now).toISOString() }).catch(
		() => {},
	);
}

/**
 * Entries whose containers are gone, as read: {@link retireRuns} drops
 * each only while it is still that entry.
 *
 * Only when the runtime that holds them answered: from a daemon that is down,
 * an empty listing means "cannot tell", and retiring on that would throw away
 * the only record of a stack that is still there. A checkout that no longer
 * exists is the one case that needs no listing to be sure.
 */
function finishedRuns(
	runs: RunEntry[],
	groups: ContainerGroup[],
	answered: ContainerRuntimeName[],
	alive: (run: RunEntry) => boolean,
): RunEntry[] {
	const runtimeAnswered = (run: RunEntry) => {
		const recorded = recordedContainerRuntimes(run);
		return recorded.length > 0
			? recorded.every(({ runtime }) => answered.includes(runtime))
			: answered.length > 0;
	};
	return runs.filter(
		(run) =>
			!alive(run) &&
			!groups.some((group) => sameStack(group, run)) &&
			// Its stacks are only recorded here; retiring would orphan them.
			!hasRecordedStacks(run) &&
			(runtimeAnswered(run) || checkoutDeleted(run.root)),
	);
}
