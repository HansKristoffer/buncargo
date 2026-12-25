import { basename } from "node:path";
import { isRecord, pick, typedSwitch } from "hanzio";
import { sameCheckoutPath } from "./canonical-path";
import { buncargoCli } from "./cli-entry";
import { withFileLock } from "./file-lock";
import { getWorktreeName } from "./ports";
import { isProcessAlive } from "./process/lifecycle";
import {
	processIdentityMatcherAsync,
	readCurrentProcessIdentityAsync,
} from "./process-identity";
import { sharedRead } from "./read-scope";
import {
	type ListRegistryReadOptions,
	readJsonDocumentSync,
	StateFileUnreadableError,
	StateFileVersionError,
} from "./registry-file";
import {
	CHECKOUT_HOLD,
	getRunsPath,
	LIVE,
	MAX_APP_MILESTONES,
	REGISTRY_VERSION,
	type RunAppEntry,
	type RunAppMilestone,
	type RunAppStatus,
	type RunDetailEntry,
	type RunEntry,
	type RunHold,
	type RunLifecycle,
	type RunSeedEntry,
	type RunServiceEntry,
	type RunServiceStatus,
	type RunStackEntry,
	runPhase,
	runsRegistry,
} from "./run-registry-read";
import { WATCHDOG_OWNER_DEAD_GRACE_MS } from "./watchdog-constants";

export * from "./run-registry-read";

/**
 * What is running on this machine (`~/.buncargo/runs.json`): each run's
 * identity, apps, services, hold and lifecycle, written under `withFileLock`
 * and read without config, Docker or git (docs/internals/run-registry-and-sweep.md).
 */

export interface HoldExpiry {
	ended: "released" | "lost";
	/** Epoch ms of the release or of the sweep first finding the owner gone. */
	endedAt: number;
	/** How long after `endedAt`. */
	holdMs: number;
	/** The hold is one this run reused from an earlier run. */
	inherited: boolean;
}

/**
 * When a finished run's containers are due to come down, or `undefined` while
 * nothing dates that. A crash leaves nobody to come back for them, so a run's own
 * hold gives way to {@link WATCHDOG_OWNER_DEAD_GRACE_MS}; one reused from an
 * earlier run applies however this one ended.
 */
export function holdExpiry(
	run: Pick<RunEntry, "lifecycle" | "hold">,
): HoldExpiry | undefined {
	const { lifecycle, hold } = run;
	if (lifecycle.state === "live" || hold.kind === "checkout") return undefined;
	const endedAt = Date.parse(lifecycle.at);
	if (Number.isNaN(endedAt)) return undefined;
	const crashed = lifecycle.state === "lost" && !hold.inherited;
	return {
		ended: lifecycle.state,
		endedAt,
		holdMs: crashed ? WATCHDOG_OWNER_DEAD_GRACE_MS : hold.ms,
		inherited: hold.inherited,
	};
}

/**
 * The registry's entries. A file an older buncargo wrote (`runs.json` v1)
 * reads as empty, strict or not: its entries cannot be read, and the next
 * write replaces it, keeping its bytes in a `runs.json.recovery-*` file.
 */
export async function loadRuns(
	options: ListRegistryReadOptions = {},
): Promise<RunEntry[]> {
	try {
		return await runsRegistry.read(getRunsPath(), options);
	} catch (error) {
		const older =
			error instanceof StateFileUnreadableError &&
			!(error instanceof StateFileVersionError) &&
			olderRegistryOnDisk();
		if (older) return [];
		throw error;
	}
}

function olderRegistryOnDisk(): boolean {
	const version = readJsonDocumentSync(getRunsPath(), (value) =>
		isRecord(value) && typeof value.version === "number"
			? value.version
			: undefined,
	);
	return version !== undefined && version < REGISTRY_VERSION;
}

/**
 * Whether each entry's run is still going ({@link runPhase} says `live`),
 * answered with one `ps` for the whole list.
 */
export async function runLivenessAsync(
	runs: readonly RunEntry[],
): Promise<(run: RunEntry) => boolean> {
	const checkable = runs.filter((run) => run.lifecycle.state !== "released");
	if (checkable.length === 0) return () => false;
	const matches = await processIdentityMatcherAsync(checkable);
	return (run) => runPhase(run, matches(run)) === "live";
}

/**
 * The entries a publish keeps: a run whose process is gone and that owns no
 * containers is dropped. One with containers stays, since its entry is the only
 * record of what they are for: the sweep, `stop` and {@link retireProjectRuns}
 * remove it.
 *
 * Liveness is `kill(pid, 0)` alone: a `ps` here would fork under the
 * registry's lock. A reused pid keeps an entry until the sweep compares identities.
 */
function prunedForPublish(runs: readonly RunEntry[]): RunEntry[] {
	return runs.filter(
		(run) =>
			run.services.length > 0 ||
			runPhase(run, isProcessAlive(run.pid)) === "live",
	);
}

/** The entry a run starts from, owned by this process and called back through `cli`. */
export async function buildRunEntryAsync(
	input: {
		sessionId: string;
		projectPrefix: string;
		projectName: string;
		suffix?: string;
		profile?: string;
		root: string;
		isWorktree: boolean;
	},
	signal?: AbortSignal,
): Promise<RunEntry> {
	const { isWorktree, ...identity } = input;
	const worktree = isWorktree
		? (getWorktreeName(input.root) ?? basename(input.root))
		: null;
	const processIdentity = await readCurrentProcessIdentityAsync(signal);
	const now = new Date().toISOString();
	return {
		...identity,
		processIdentity,
		worktree,
		pid: process.pid,
		startedAt: now,
		updatedAt: now,
		lifecycle: LIVE,
		hold: CHECKOUT_HOLD,
		hosts: null,
		cli: buncargoCli(),
		apps: [],
		services: [],
	};
}

/** Read, change and write the registry under its lock, skipping no-op writes. */
async function updateRuns(
	change: (runs: RunEntry[]) => RunEntry[] | undefined,
): Promise<void> {
	const path = getRunsPath();
	await withFileLock(path, () => runsRegistry.update(path, change));
}

/** {@link updateRuns}, entry by entry: one returned as it came is unchanged. */
async function updateEachRun(
	change: (run: RunEntry) => RunEntry,
): Promise<void> {
	await updateRuns((runs) => {
		const next = runs.map(change);
		const changed = next.some((run, index) => run !== runs[index]);
		return changed ? next : undefined;
	});
}

/**
 * Claim a session's entry (`run-claim.ts`): the containers are this run's from
 * now. Inserted, or made the claim's over the one already there.
 */
export async function publishRun(run: RunEntry): Promise<void> {
	await publish(run, claimedOver);
}

/** Describe what a session serves (`run-publish.ts`), over its claim. */
export async function describeRun(run: RunEntry): Promise<void> {
	await publish(run, describedOver);
}

/**
 * Write a session's whole entry, `over` the one already there. Every write of
 * an entry is its owner's, so either kind turns `lost` back to `live`: the
 * owner is demonstrably alive.
 */
async function publish(
	run: RunEntry,
	over: (existing: RunEntry, run: RunEntry) => RunEntry,
): Promise<void> {
	await updateRuns((runs) => {
		const next = prunedForPublish(runs);
		const index = next.findIndex((entry) => entry.sessionId === run.sessionId);
		if (index === -1) return [...next, run];

		next[index] = over(next[index], run);
		return next;
	});
}

/**
 * A claim decides the lifecycle: the selected services, their stacks, the
 * hold, and that the run is live again. The rest of the entry stays.
 */
function claimedOver(existing: RunEntry, run: RunEntry): RunEntry {
	// A claim reopening a finished entry (`releaseRun()`, then `start()`
	// again) starts a new run: ranking (`newestLifecycleFirst`) and the
	// claims a teardown releases date from it. Its seed is the old run's.
	const reopened =
		existing.lifecycle.state === "live"
			? {}
			: { startedAt: run.startedAt, seed: undefined, seedPlanned: undefined };
	return {
		...existing,
		...run,
		startedAt: existing.startedAt,
		...reopened,
		// What only a describe says: the claim has none yet.
		hosts: existing.hosts,
		apps: existing.apps,
		// A claim that exports nothing clears the last claim's.
		exports: run.exports,
		stacks: mergedStacks(existing.stacks, run.stacks),
		// The claim's selection, over what a describe said about each.
		services: run.services.map((service) => ({
			...existing.services.find((entry) => entry.name === service.name),
			problem: undefined,
			...service,
		})),
	};
}

/**
 * A describe says what the run serves: apps, hosts, URLs, tasks. It never
 * touches the lifecycle, so one that lands after a release cannot reopen it,
 * and it never drops what other writers recorded: app rows' processes and
 * states, captures, a service's `problem`, the seed.
 */
function describedOver(existing: RunEntry, run: RunEntry): RunEntry {
	const { lifecycle } = existing;
	return {
		...run,
		startedAt: existing.startedAt,
		lifecycle: lifecycle.state === "released" ? lifecycle : LIVE,
		hold: existing.hold,
		stacks: existing.stacks,
		captures: existing.captures,
		details: run.details ?? existing.details,
		seed: existing.seed,
		apps: run.apps.map((app) => describedApp(existing.apps, app)),
		services: describedServices(existing.services, run.services),
	};
}

/**
 * The stacks a claim leaves on its entry: every stack already recorded, which
 * may be standing in the idle hold, with the claim's own over any of the same
 * name. A claim that selects no stack must not drop one only this entry names.
 */
function mergedStacks(
	recorded: RunStackEntry[] | undefined,
	claimed: RunStackEntry[] | undefined,
): RunStackEntry[] | undefined {
	if (recorded === undefined) return claimed;
	if (claimed === undefined) return recorded;
	const names = new Set(claimed.map((stack) => stack.name));
	return [...recorded.filter((stack) => !names.has(stack.name)), ...claimed];
}

/**
 * A described app row over the one already there: the description is fresh,
 * the process and its state are what the spawner last reported. A reused app
 * has no process of this run's to keep.
 */
function describedApp(
	current: readonly RunAppEntry[],
	app: RunAppEntry,
): RunAppEntry {
	const previous = current.find((entry) => entry.name === app.name);
	if (!previous) return app;
	// Only the tunnel coordinator writes it, and a describe never says it.
	const { tunnelUrl } = previous;
	if (app.status === "reused" || previous.status === "reused") {
		return { ...app, tunnelUrl };
	}

	const keepsPublicUrl =
		app.publicUrl === undefined && previous.publicUrl !== undefined;
	return {
		...app,
		tunnelUrl,
		...(keepsPublicUrl ? pick(previous, ["publicUrl", "openUrl"]) : {}),
		...pick(previous, ["pid", "processIdentity", "milestones", "exit"]),
		attached: app.attached ?? previous.attached,
		status: previous.status,
	};
}

/**
 * Described services over the claimed ones. Only a claim chooses which
 * services the entry holds, so a describe that lists fewer (an app-only
 * describe after the claim was released) keeps the rest: they are the
 * containers' record. A `problem` stays until the service watch clears it.
 */
function describedServices(
	current: readonly RunServiceEntry[],
	described: readonly RunServiceEntry[],
): RunServiceEntry[] {
	const added = described.filter(
		(entry) => !current.some((service) => service.name === entry.name),
	);
	return [...mergeServices(current, described), ...added];
}

/**
 * Mark a session finished, keeping its containers for the hold; one with no
 * services is removed. The first release wins: teardown, the signal handler and
 * `stop()` can all reach this, and each stamp would push the hold later.
 */
export async function releaseRun(sessionId: string): Promise<void> {
	await updateRuns((runs) => {
		const current = runs.find((entry) => entry.sessionId === sessionId);
		if (!current || current.lifecycle.state === "released") return undefined;
		if (current.services.length === 0) {
			return runs.filter((entry) => entry !== current);
		}

		const at = new Date().toISOString();
		const released: RunEntry = {
			...current,
			lifecycle: { state: "released", at },
			updatedAt: at,
		};
		return runs.map((entry) => (entry === current ? released : entry));
	});
}

/**
 * When a session last changed state: released, found gone, or started. What
 * "newest" means wherever one session speaks for a stack. Not `updatedAt`: a
 * dead session's service watch writing a `problem` would make it the owner.
 */
function runLifecycleAt(
	run: Pick<RunEntry, "lifecycle" | "startedAt">,
): string {
	return run.lifecycle.state === "live" ? run.startedAt : run.lifecycle.at;
}

/** Sort order for {@link runLifecycleAt}, newest first. */
export function newestLifecycleFirst(
	a: Pick<RunEntry, "lifecycle" | "startedAt">,
	b: Pick<RunEntry, "lifecycle" | "startedAt">,
): number {
	return runLifecycleAt(b).localeCompare(runLifecycleAt(a));
}

/**
 * The hold a run that asks for none takes over, when it is about to reuse a
 * stack another run left in its hold: the newest finished entry's for the same
 * project and checkout, when it is timed. Reads the owner by `kill(pid, 0)`, so
 * the start path forks no `ps`.
 */
export function holdToInherit(
	runs: readonly RunEntry[],
	target: { projectName: string; root: string },
): RunHold {
	// The newest decides: one that kept its containers on purpose
	// (`--keep-containers`) is not overruled by an older hold.
	const [newest] = runs
		.filter(
			(run) =>
				run.projectName === target.projectName &&
				run.root === target.root &&
				runPhase(run, isProcessAlive(run.pid)) !== "live" &&
				run.services.length > 0,
		)
		.sort(newestLifecycleFirst);
	if (newest?.hold.kind !== "timed") return CHECKOUT_HOLD;
	return { kind: "timed", ms: newest.hold.ms, inherited: true };
}

type LifecycleFields = Pick<RunEntry, "sessionId" | "startedAt" | "lifecycle">;

/**
 * Whether an entry is still one of those read: it has not started again,
 * released or been found gone since. A session that released and claimed
 * again under the same id between a read and a write is live by then.
 */
function unchangedSince(
	read: readonly LifecycleFields[],
	current: RunEntry,
): boolean {
	const expected = read.find((entry) => entry.sessionId === current.sessionId);
	return (
		expected !== undefined &&
		expected.startedAt === current.startedAt &&
		expected.lifecycle.state === current.lifecycle.state &&
		runLifecycleAt(expected) === runLifecycleAt(current)
	);
}

/** Drop entries, each only while it is still the one that was read; returns those dropped. */
export async function retireRuns(
	entries: readonly LifecycleFields[],
): Promise<RunEntry[]> {
	if (entries.length === 0) return [];
	let retired: RunEntry[] = [];
	await updateRuns((runs) => {
		retired = runs.filter((entry) => unchangedSince(entries, entry));
		if (retired.length === 0) return undefined;
		return runs.filter((entry) => !retired.includes(entry));
	});
	return retired;
}

/** A runtime, and the binary, a project's containers go up or down through. */
type ContainerRuntimeRef = Pick<
	NonNullable<RunServiceEntry["container"]>,
	"runtime" | "binary"
>;

function runtimeKey(ref: ContainerRuntimeRef) {
	return `${ref.runtime}\0${ref.binary ?? ""}`;
}

/** Every runtime and binary an entry's containers were started through. */
export function recordedContainerRuntimes(
	run: Pick<RunEntry, "services">,
): ContainerRuntimeRef[] {
	const byKey = new Map<string, ContainerRuntimeRef>();
	for (const { container } of run.services) {
		if (container && !byKey.has(runtimeKey(container))) {
			byKey.set(runtimeKey(container), container);
		}
	}

	return [...byKey.values()];
}

/**
 * Whether a finished entry of a project holds nothing once a teardown came
 * down on `downed`: every container it records was on one of them. A teardown
 * that downed no runtime retires nothing, and an entry whose stack another
 * runtime holds is kept, or that stack would have no owner record.
 */
export function heldOnlyOn(
	run: Pick<RunEntry, "services">,
	downed: readonly ContainerRuntimeRef[],
): boolean {
	const keys = new Set(downed.map(runtimeKey));
	return (
		keys.size > 0 &&
		recordedContainerRuntimes(run).every((ref) => keys.has(runtimeKey(ref)))
	);
}

/**
 * Drop a session's entry after its explicit teardown, with the project's
 * finished entries that hold nothing afterwards ({@link heldOnlyOn}). A live
 * session in the same checkout keeps its entry.
 */
export async function retireProjectRuns(target: {
	projectName: string;
	root: string;
	sessionId: string;
	downed: readonly ContainerRuntimeRef[];
}): Promise<void> {
	const others = (await loadRuns()).filter(
		(entry) =>
			entry.projectName === target.projectName &&
			entry.root === target.root &&
			entry.sessionId !== target.sessionId &&
			heldOnlyOn(entry, target.downed),
	);
	// Before the lock, which every run on the machine writes under: it forks
	// `ps` (none for no `others`), and a fork inside stalls every start.
	const alive = await runLivenessAsync(others);
	const finished = others.filter((entry) => !alive(entry));
	await updateRuns((runs) => {
		const next = runs.filter(
			(entry) =>
				entry.sessionId !== target.sessionId &&
				!unchangedSince(finished, entry),
		);
		return next.length === runs.length ? undefined : next;
	});
}

/**
 * Forget stacks the sweep has stopped, so the entry can retire like any other.
 * Only on an entry still the one that was read: a session that claimed again
 * meanwhile may have started those stacks again.
 */
export async function clearRunStacks(
	entries: readonly LifecycleFields[],
): Promise<void> {
	await updateEachRun((entry) =>
		entry.stacks !== undefined && unchangedSince(entries, entry)
			? { ...entry, stacks: undefined }
			: entry,
	);
}

/** What a sweep's reading of an owner changes; a released run stays released. */
export function ownerChange(
	run: Pick<RunEntry, "lifecycle">,
	alive: boolean,
): "lost" | "back" | undefined {
	if (run.lifecycle.state === "live" && !alive) return "lost";
	if (run.lifecycle.state === "lost" && alive) return "back";
	return undefined;
}

/**
 * Record when the sweep first found each owner in `lost` gone, and make the
 * entries in `back`, whose owner it found running again, live. Only an entry
 * still `live` on disk is stamped, so the grace counts from the first notice.
 * The entries in memory change only once the write has succeeded.
 */
export async function markOwnersLost(input: {
	lost: readonly Pick<RunEntry, "sessionId" | "lifecycle">[];
	back: readonly Pick<RunEntry, "sessionId" | "lifecycle">[];
	at: string;
}): Promise<void> {
	if (input.lost.length === 0 && input.back.length === 0) return;
	const lost = new Set(input.lost.map((run) => run.sessionId));
	const back = new Set(input.back.map((run) => run.sessionId));
	const stamped: RunLifecycle = { state: "lost", at: input.at };
	await updateEachRun((entry) => {
		if (lost.has(entry.sessionId) && ownerChange(entry, false) === "lost")
			return { ...entry, lifecycle: stamped };
		if (back.has(entry.sessionId) && ownerChange(entry, true) === "back")
			return { ...entry, lifecycle: LIVE };
		return entry;
	});
	for (const run of input.lost) run.lifecycle = stamped;
	for (const run of input.back) run.lifecycle = LIVE;
}

type RunAppUpdate = Partial<RunAppEntry> & { name: string };
type RunServiceUpdate = Partial<RunServiceEntry> & { name: string };

export interface RunPatch {
	/**
	 * Apps whose restart the run began: back to `starting` whatever their rows
	 * said, or `restart && wait` would return on the process being replaced.
	 */
	restarting?: string[];
	apps?: RunAppUpdate[];
	services?: RunServiceUpdate[];
	/**
	 * Steps apps' processes reached (`AppConfig.milestones`, and steps
	 * integrations report), appended to each app's row while it still shows
	 * that `pid`: a step a replaced process printed late is never the new one's.
	 */
	milestones?: Array<RunAppMilestone & { app: string; pid: number }>;
	/** Merged into the existing captures. */
	captures?: Record<string, string>;
	/** Replaces the non-secret exported env published to linked checkouts. */
	exports?: Record<string, string>;
	details?: RunDetailEntry[];
	/** Replaces the seed's state (see {@link RunEntry.seed}). */
	seed?: RunSeedEntry;
}

/**
 * An app row after one update from its run, or from `stop`. A new pid on an
 * ended row is a restart; on a running one, the app adopting a detached pid,
 * which keeps its state. Otherwise an ended row stays ended, and `stopped`
 * outranks `failed`: an app that exits non-zero on SIGTERM was still stopped.
 */
function nextAppRow(row: RunAppEntry, update: RunAppUpdate): RunAppEntry {
	const ended = row.status === "stopped" || row.status === "failed";
	const newProcess = update.pid !== undefined && update.pid !== row.pid;
	if (newProcess) {
		const fresh = ended ? "starting" : row.status;
		// The steps and the exit were the last process's.
		const { milestones: _last, exit: _exit, ...kept } = row;
		return { ...kept, ...update, status: update.status ?? fresh };
	}
	// `stop <app>` signals from outside, so its run sees an unasked exit,
	// recorded before or after the stop's own: stopped is what happened.
	const stoppedAlready = row.status === "stopped" && update.exit !== undefined;
	return {
		...row,
		...update,
		...(stoppedAlready ? { exit: row.exit } : {}),
		status: nextAppStatus(row.status, update.status),
	};
}

function nextAppStatus(
	current: RunAppStatus,
	incoming: RunAppStatus | undefined,
): RunAppStatus {
	if (incoming === undefined) return current;
	return typedSwitch(current, {
		stopped: () => current,
		failed: () => (incoming === "stopped" ? incoming : current),
		starting: () => incoming,
		ready: () => incoming,
		reused: () => incoming,
	});
}

function mergeApps(
	current: RunAppEntry[],
	patch: Pick<RunPatch, "apps" | "restarting" | "milestones">,
): RunAppEntry[] {
	const restarting = new Set(patch.restarting);
	return current.map((row) => {
		const restarted =
			restarting.has(row.name) && row.status !== "reused"
				? { ...row, status: "starting" as const, exit: undefined }
				: row;
		// An update for an app not in the run is dropped rather than inserted:
		// a half-populated entry would show in the UI as a real app.
		const updated = (patch.apps ?? [])
			.filter((update) => update.name === row.name)
			.reduce(nextAppRow, restarted);
		return withMilestones(updated, patch.milestones);
	});
}

/** `row` with the milestones its current process reached appended, capped. */
function withMilestones(
	row: RunAppEntry,
	milestones: RunPatch["milestones"],
): RunAppEntry {
	const reached = (milestones ?? []).filter(
		(milestone) => milestone.app === row.name && milestone.pid === row.pid,
	);
	if (reached.length === 0) return row;
	const appended = [
		...(row.milestones ?? []),
		...reached.map(({ text, at, failed }) => ({ text, at, failed })),
	];
	return { ...row, milestones: appended.slice(-MAX_APP_MILESTONES) };
}

/**
 * A service row's status after an update: `ready` never undoes `stopped`,
 * since a describe or a queued readiness report could land after `buncargo stop
 * <service>`. Starting the service again marks it `starting` first.
 */
function nextServiceStatus(
	current: RunServiceStatus,
	incoming: RunServiceStatus | undefined,
): RunServiceStatus {
	if (incoming === undefined) return current;
	if (current === "stopped" && incoming === "ready") return current;
	return incoming;
}

function nextServiceRow(
	row: RunServiceEntry,
	update: RunServiceUpdate,
): RunServiceEntry {
	const status = nextServiceStatus(row.status, update.status);
	return { ...row, ...update, status };
}

function mergeServices(
	current: readonly RunServiceEntry[],
	updates: readonly RunServiceUpdate[],
): RunServiceEntry[] {
	return current.map((service) =>
		updates
			.filter((update) => update.name === service.name)
			.reduce(nextServiceRow, service),
	);
}

/**
 * Update parts of a session's entry in place. Addressed by session alone, so
 * a run that was taken over can only write to its own entry.
 */
export async function patchRun(
	sessionId: string,
	patch: RunPatch,
): Promise<void> {
	await patchRunBatch(sessionId, [patch]);
}

/** Apply ordered updates under one lock, including terminal-state protections. */
export async function patchRunBatch(
	sessionId: string,
	patches: readonly RunPatch[],
): Promise<void> {
	await updateEachRun((entry) => {
		if (entry.sessionId !== sessionId) return entry;
		const patched = patches.reduce(applyRunPatch, entry);
		if (JSON.stringify(patched) === JSON.stringify(entry)) return entry;
		return { ...patched, updatedAt: new Date().toISOString() };
	});
}

function applyRunPatch(current: RunEntry, patch: RunPatch): RunEntry {
	const exports = patch.exports ?? current.exports ?? {};
	return {
		...current,
		captures: patch.captures
			? { ...current.captures, ...patch.captures }
			: current.captures,
		exports: Object.keys(exports).length > 0 ? exports : undefined,
		details: patch.details ?? current.details,
		seed: patch.seed ?? current.seed,
		apps: mergeApps(current.apps, patch),
		services: mergeServices(current.services, patch.services ?? []),
	};
}

/** Runs grouped by project, main checkout first, then worktrees by start time. */
export function groupRunsByProject(runs: RunEntry[]): Map<string, RunEntry[]> {
	const groups = Map.groupBy(
		runs,
		(run) => run.projectPrefix || run.projectName,
	);
	for (const entries of groups.values()) {
		entries.sort((a, b) => {
			if (!a.worktree && b.worktree) return -1;
			if (a.worktree && !b.worktree) return 1;
			return a.startedAt.localeCompare(b.startedAt);
		});
	}
	return groups;
}

/** Every independent live session using this checkout. */
export async function findRunsByRoot(root: string): Promise<RunEntry[]> {
	return (await findCheckoutRuns(root)).live;
}

/** {@link readRunsWithLiveness} for one checkout's entries. */
export function findCheckoutRuns(root: string) {
	return readRunsWithLiveness((run) => sameCheckoutPath(run.root, root));
}

/**
 * The entries `select` keeps, with one liveness read between them. `held`: the
 * finished ones whose services may still stand, which `stop` can take down.
 */
export async function readRunsWithLiveness(
	select: (run: RunEntry) => boolean = () => true,
): Promise<{
	runs: RunEntry[];
	alive: (run: RunEntry) => boolean;
	live: RunEntry[];
	held: RunEntry[];
}> {
	const runs = (await readAllRuns()).filter(select);
	const alive = await runLivenessAsync(runs);
	return {
		runs,
		alive,
		live: runs.filter(alive),
		held: runs.filter((run) => !alive(run) && run.services.length > 0),
	};
}

/** Every entry with its liveness, read once per doctor run ({@link sharedRead}). */
export function readRunsAndLiveness() {
	return sharedRead("runs-and-liveness", () => readRunsWithLiveness());
}

/** Inspection filters stale owners in memory without mutating persisted state. */
export async function readLiveRuns(): Promise<RunEntry[]> {
	return (await readRunsWithLiveness()).live;
}

/**
 * Every entry, live or retired. Strict, so a registry that cannot be read
 * throws rather than reading as empty: to the sweep, that would make every stack
 * on the machine look unowned.
 */
export async function readAllRuns(): Promise<RunEntry[]> {
	return loadRuns({ strict: true });
}
