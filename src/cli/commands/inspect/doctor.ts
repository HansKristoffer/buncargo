import { getErrorMessage, typedSwitch } from "hanzio";
import { describeUnknownProfile } from "../../../config";
import {
	buncargoContainersOf,
	type ContainerRuntimeAdapter,
	containerRuntimeCandidates,
	containerRuntimeForEnv,
	getContainerRuntimeAdapter,
	orphanedVolumes,
	portOwnersOf,
	type RuntimeContainer,
	readVolumeReports,
	type SweepResult,
	sweepOrphanedContainers,
} from "../../../container-runtime";
import { sameCheckoutPath } from "../../../core/canonical-path";
import { inDiscardedCheckout } from "../../../core/checkout-presence";
import {
	describeLoopbackHijack,
	doctorFixHosts,
	type HostsFixIssue,
	isRouteLive,
	loadHostRoutes,
	OUTDATED_DAEMON_MESSAGE,
	OVERLAY_HOSTS_PROTOCOL,
	type ProxyHealth,
	readHostsDaemonHealth,
	reloadAge,
	unservedHostnames,
} from "../../../core/hosts";
import { browserTrustWarnings } from "../../../core/hosts/browser-trust";
import { getCaPath, isCaTrusted } from "../../../core/hosts/mkcert";
import { hasDeclinedHosts } from "../../../core/hosts/onboarding";
import { describeStaleHostsService } from "../../../core/hosts/service";
import {
	diagnoseTailscaleHosts,
	sweepTailscaleServe,
	type TailscaleServeDeps,
	tailscaleServeDeps,
} from "../../../core/hosts/tailscale-serve";
import { linkStartupIssues, resolveLinksFromRuns } from "../../../core/links";
import {
	barDecline,
	isBarSupported,
	readInstalledBarInfo,
} from "../../../core/menubar";
import {
	describeOffsetClaimOverlap,
	overlappingOffsetClaims,
	readAllOffsetClaims,
	readHeldOffsetClaims,
	sharedProjectNameClaims,
} from "../../../core/offset-claims";
import { allocatedExtraPorts } from "../../../core/port-allocation";
import { unallocatedPortsMessage } from "../../../core/port-exhaustion";
import { appPorts } from "../../../core/ports";
import {
	classifyPortOccupant,
	createPortOwnerSnapshotAsync,
	formatPortOwner,
	killPortOwner,
	mergeContainerOwners,
	withBindProbe,
} from "../../../core/process";
import { shareReads } from "../../../core/read-scope";
import { describeRemoval, readRemovals } from "../../../core/removal-log";
import {
	REGISTRY_VERSION,
	type RunEntry,
	readRunsAndLiveness,
} from "../../../core/run-registry";
import { type HostsMode, profileHostsMode } from "../../../core/runtime-flags";
import { invokingUserIdentity } from "../../../core/state-paths";
import { plural } from "../../../core/style";
import { describeSwept } from "../../../core/watchdog-loop";
import { internalsOf } from "../../../environment";
import { loadDevEnv } from "../../../loader";
import type {
	AnyDevEnvironment,
	BuncargoContainer,
	BuncargoVolume,
	ContainerRuntimeName,
	SetupCheck,
} from "../../../types";
import {
	buildCheckContext,
	type CheckResult,
	describeCheckFailures,
	isWarning,
	runChecks,
} from "../../checks";
import { BASE_EXITS, defineCommand } from "../../command-spec";
import { allChecks } from "../../core-checks";
import { CliError } from "../../errors";
import * as log from "../../log";
import {
	type FileHolder,
	type FileTableUsage,
	readFileTableUsage,
	readTopFileHolders,
} from "./file-table";

type DevEnv = Awaited<ReturnType<typeof loadDevEnv>>;

/** Every setup check, core, config and integrations; `setup` fixes what fails. */
async function checkSetupChecks(
	report: DoctorReport,
	env: DevEnv,
	reachable: Reachable,
): Promise<CheckResult[]> {
	const anyEnv = env as AnyDevEnvironment;
	const internals = internalsOf(anyEnv);
	const checks = allChecks(anyEnv, internals.config.setupChecks, {
		egressGuardEnabled: internals.config.egressGuard?.enabled,
		tasks: internals.config.tasks,
		runtimeUp: () => reachable.has(env.containerRuntime),
	});
	const results = await runChecks(checks, buildCheckContext(anyEnv, internals));

	for (const result of results) {
		const [line] = describeCheckFailures([result]);

		if (result.ok) {
			report.note(result.check.name);
		} else if (isWarning(result)) {
			report.warn(line);
		} else {
			report.issue(`${line} (\`buncargo setup\` offers the fix)`);
		}
	}
	return results;
}

/** Same pass or failure, for the same reason. */
function sameOutcome(a: CheckResult, b: CheckResult): boolean {
	return a.ok === b.ok && a.detail === b.detail;
}

/**
 * The results of a profile's checks that say something the selected
 * environment's did not: a check only that profile has, or one whose outcome
 * there differs (a Node check passes vacuously until a `functions` profile
 * adds the Functions emulator). Each is named with the profile.
 */
export function profileOnlyResults(
	profile: string,
	selected: readonly CheckResult[],
	inProfile: readonly CheckResult[],
): CheckResult[] {
	const byName = new Map(selected.map((result) => [result.check.name, result]));
	return inProfile
		.filter((result) => {
			const same = byName.get(result.check.name);
			return !same || !sameOutcome(same, result);
		})
		.map((result) => ({
			...result,
			check: {
				...result.check,
				name: `${result.check.name} (profile ${profile})`,
			},
		}));
}

/**
 * The setup checks of the integrations `profileEnv` changes: only those can
 * differ, as a profile changes nothing else that has checks. An integration
 * it leaves alone is the very object the selected environment has. What the
 * changed ones ask the machine again (the Functions workers, Java, Node,
 * `git check-ignore`) is read once per doctor run (`read-scope.ts`).
 */
function changedIntegrationChecks(
	env: AnyDevEnvironment,
	profileEnv: AnyDevEnvironment,
): SetupCheck[] {
	const unchanged = new Set(env.integrations ?? []);
	return (profileEnv.integrations ?? [])
		.filter((integration) => !unchanged.has(integration))
		.flatMap((integration) => integration.setupChecks ?? []);
}

/**
 * Without `--profile`: the checks of every other profile that changes the
 * integrations, said where they differ. A failure there is a warning, never
 * an issue: this checkout's `dev` does not start that profile, and
 * `doctor --profile=<name>` checks it in full.
 */
async function checkOtherProfiles(
	report: DoctorReport,
	env: DevEnv,
	selected: readonly CheckResult[],
): Promise<void> {
	const internals = internalsOf(env);
	for (const [name, profile] of Object.entries(env.profiles ?? {})) {
		if (name === "default" || name === internals.activeProfile) continue;
		if (profile.integrations === undefined) continue;

		let profileEnv: AnyDevEnvironment;
		try {
			profileEnv = internals.withProfile(name);
		} catch (error) {
			report.warn(`Profile ${name}: ${getErrorMessage(error)}`);
			continue;
		}
		const profileInternals = internalsOf(profileEnv);
		const results = await runChecks(
			changedIntegrationChecks(env, profileEnv),
			buildCheckContext(profileEnv, profileInternals),
		);
		for (const result of profileOnlyResults(name, selected, results)) {
			if (result.ok) {
				report.note(result.check.name);
				continue;
			}
			const [line] = describeCheckFailures([result]);
			report.warn(`${line} (\`buncargo doctor --profile=${name}\` checks it)`);
		}
	}
}

/** A runtime that answered, with the containers it listed. */
interface Listed {
	runtime: ContainerRuntimeAdapter;
	containers: RuntimeContainer[];
}

/**
 * The container runtimes that answered, each listed once per doctor run:
 * the listing is the probe (as in the sweep), and the port owners, the
 * orphan sweep and the prunable volumes all read it. A runtime `--fix` (or
 * the second look without it) found running is added.
 */
type Reachable = Map<ContainerRuntimeName, Listed>;

async function listContainers(
	runtime: ContainerRuntimeAdapter,
): Promise<Listed | undefined> {
	try {
		return { runtime, containers: await runtime.containers() };
	} catch {
		// Down, not installed or not answering: it has nothing for us.
		return undefined;
	}
}

async function listReachable(
	runtimes: readonly ContainerRuntimeAdapter[],
): Promise<Reachable> {
	const listed = await Promise.all(runtimes.map(listContainers));
	return new Map(
		listed.flatMap((item) => (item ? [[item.runtime.name, item]] : [])),
	);
}

/** The adapter with its listing answered from doctor's one reading. */
function listedAdapter(listed: Listed): ContainerRuntimeAdapter {
	return { ...listed.runtime, containers: async () => listed.containers };
}

interface Registry {
	runs: readonly RunEntry[];
	alive: (run: RunEntry) => boolean;
	/** Why `runs.json` could not be read; the runs are empty then. */
	error?: string;
}

/** The runs doctor reads once and every check shares. */
async function readRegistry(): Promise<Registry> {
	try {
		return await readRunsAndLiveness();
	} catch (error) {
		return { runs: [], alive: () => false, error: getErrorMessage(error) };
	}
}

/** The registry without the runs the sweep just retired. */
function afterSweep(
	registry: Registry,
	swept: SweepResult | undefined,
): Registry {
	const retired = new Set(swept?.retired.map((run) => run.sessionId));
	if (retired.size === 0) return registry;
	const runs = registry.runs.filter((run) => !retired.has(run.sessionId));
	return { ...registry, runs };
}

/**
 * Whether this environment starts containers: with no services, from the
 * config or an integration's stack, `dev` never reaches the runtime, so
 * doctor and status leave it out.
 */
function usesContainers(env: DevEnv | undefined): boolean {
	return env === undefined || Object.keys(env.services).length > 0;
}

/** Above this share of the open-file table, name who holds the most. */
const FILE_TABLE_NOTE = 0.5;

/** Above this share the table is nearly full and doctor reports an issue. */
const FILE_TABLE_ISSUE = 0.8;

/**
 * A limit past what a number holds exactly is no limit: Linux reports
 * `LONG_MAX` (9,223,372,036,854,775,807) for an unlimited `file-max`.
 */
const UNLIMITED_FILES = Number.MAX_SAFE_INTEGER;

export function describeFileTable(
	usage: FileTableUsage,
	holders: () => FileHolder[],
): { level: "note" | "issue"; lines: string[] } {
	if (usage.max >= UNLIMITED_FILES) {
		const open = usage.open.toLocaleString("en");
		return { level: "note", lines: [`Open files: ${open} of unlimited`] };
	}

	const share = usage.open / usage.max;
	const lines = [
		`Open files: ${usage.open.toLocaleString("en")} of ${usage.max.toLocaleString("en")} (${Math.round(share * 100)}%)`,
	];

	if (share >= FILE_TABLE_NOTE) {
		for (const holder of holders()) {
			const files = holder.files.toLocaleString("en");
			lines.push(
				`  ${files} held by ${holder.command || "?"} (pid ${holder.pid})`,
			);
		}
	}

	return { level: share >= FILE_TABLE_ISSUE ? "issue" : "note", lines };
}

function checkFileTable(report: DoctorReport): void {
	const usage = readFileTableUsage();
	if (!usage) return;

	const { level, lines } = describeFileTable(usage, () => readTopFileHolders());
	const message = lines.join("\n");

	if (level === "issue") {
		report.issue(
			`${message}\n  Near the limit, tools fail with ENFILE. A dev server under \`bun --watch\` leaks descriptors on every reload: use the app's \`watch\` config instead.`,
		);
	} else {
		report.note(message);
	}
}

/** The printed report: ✓ for what is fine, ⚠ for warnings, ✗ for issues. */
export function doctorReportLines(report: {
	notes: readonly string[];
	warnings: readonly string[];
	issues: readonly string[];
}): string[] {
	const lines = ["buncargo doctor", ""];
	for (const note of report.notes) lines.push(`  ✓ ${note}`);
	for (const warning of report.warnings) lines.push(`  ⚠ warning: ${warning}`);
	for (const issue of report.issues) lines.push(`  ✗ ${issue}`);
	if (report.issues.length === 0) lines.push("", "No issues found.");
	return lines;
}

/** Collects the doctor report so each check stays a small pure-ish function. */
class DoctorReport {
	readonly issues: string[] = [];
	readonly notes: string[] = [];
	readonly warnings: string[] = [];

	issue(message: string): void {
		this.issues.push(message);
	}

	note(message: string): void {
		this.notes.push(message);
	}

	/** Worth a look, but not a failure: no ✓, and no ✗ or exit code. */
	warn(message: string): void {
		this.warnings.push(message);
	}

	fromError(error: unknown): void {
		this.issue(getErrorMessage(error));
	}

	merge(other: DoctorReport): void {
		this.issues.push(...other.issues);
		this.notes.push(...other.notes);
		this.warnings.push(...other.warnings);
	}

	print(): void {
		for (const line of doctorReportLines(this)) log.line(line);
	}
}

/**
 * The app of a live run of this checkout listening on `port`, as doctor says
 * it: "admin of the active run", or of run <id> when there are several.
 */
export function liveAppOnPort(
	runs: readonly Pick<RunEntry, "sessionId" | "apps">[],
	port: number,
): string | undefined {
	for (const run of runs) {
		// Its `extraPorts` too: the emulators the Firebase CLI serves.
		const app = run.apps.find(
			(candidate) =>
				appPorts(candidate).includes(port) &&
				// One that crashed serves nothing: what holds its ports is left over.
				candidate.status !== "stopped" &&
				candidate.status !== "failed",
		);
		if (!app) continue;
		const which = runs.length === 1 ? "the active run" : `run ${run.sessionId}`;
		return `${app.name} of ${which}`;
	}
	return undefined;
}

/**
 * Who publishes each port, from every reachable backend's listing: doctor is
 * the command people run *because* something is wrong, so it spots a
 * container the other backend holds a port with. The selected runtime wins a
 * port both claim; none reachable names no container.
 */
function reachablePortOwners(
	reachable: Reachable,
	selected: ContainerRuntimeName,
): ReturnType<typeof portOwnersOf> {
	const isSelected = (listed: Listed) => listed.runtime.name === selected;
	const ordered = [...reachable.values()].sort(
		(a, b) => Number(isSelected(b)) - Number(isSelected(a)),
	);
	return mergeContainerOwners(
		ordered.map(({ runtime, containers }) => ({
			name: runtime.name,
			owners: portOwnersOf(containers, runtime.name),
		})),
	);
}

async function checkPortOwnership(
	report: DoctorReport,
	env: DevEnv,
	runtime: ContainerRuntimeAdapter,
	reachable: Reachable,
	liveRuns: readonly RunEntry[],
	fix: boolean,
): Promise<void> {
	// An app's `extraPorts` too: what an emulator CLI left holds those.
	const checked: [string, number][] = [
		...Object.entries(env.ports),
		...Object.entries(env.apps).flatMap(([name, app]) =>
			allocatedExtraPorts({ [name]: app }, env.ports, env.portMode).map(
				(port): [string, number] => [name, port],
			),
		),
	];
	const snapshot = await createPortOwnerSnapshotAsync({
		containers: reachablePortOwners(reachable, runtime.name),
		ports: checked.map(([, port]) => port),
	});
	const lookup = withBindProbe((port) => snapshot.owner(port));

	for (const [name, port] of checked) {
		const owner = lookup(port);
		if (!owner) continue;
		const action = classifyPortOccupant(owner, {
			root: env.root,
			projectName: env.projectName,
			runtime: runtime.name,
		});
		if (action === "kill") {
			const holder = liveAppOnPort(liveRuns, port);
			if (holder) {
				report.note(`Port ${port} (${name}) is held by ${holder}`);
			} else {
				report.warn(
					`Port ${port} (${name}) is held by a process of this checkout that no live run started (${formatPortOwner(port, owner)}). The next \`buncargo dev\` stops it.`,
				);
			}
			continue;
		}
		if (action !== "fail") continue;
		const described = formatPortOwner(port, owner, {
			runtime: runtime.name,
			checkout: { root: env.root, projectPrefix: env.projectPrefix },
		});
		// A dev server whose checkout was thrown away is nobody's any more, as
		// the sweep treats that checkout's containers.
		if (
			owner.kind !== "process" ||
			owner.cwd === undefined ||
			!inDiscardedCheckout(owner.cwd)
		) {
			report.issue(described);
			continue;
		}
		if (!fix) {
			report.issue(
				`${described}, a checkout that was deleted. \`buncargo doctor --fix\` stops it.`,
			);
			continue;
		}
		try {
			// Only the process just judged: a port that changed hands since is
			// somebody else's, and is left alone.
			const stopped = await killPortOwner(port, {
				runtime,
				onlyPids: owner.pids,
			});
			if (stopped) {
				report.note(
					`Stopped process ${owner.pids.join(", ")} on port ${port}: its checkout ${owner.cwd} was deleted`,
				);
			} else {
				report.note(`Port ${port} was freed while doctor ran`);
			}
		} catch (error) {
			report.issue(
				`Could not stop process ${owner.pids.join(", ")} on port ${port}: ${getErrorMessage(error)}`,
			);
		}
	}
}

/** Two checkouts whose blocks overlap collide whenever both run (a lost race). */
function checkOffsetClaims(report: DoctorReport): void {
	const claims = readHeldOffsetClaims();

	for (const overlap of overlappingOffsetClaims(claims)) {
		report.issue(
			`${describeOffsetClaimOverlap(overlap)}. Move one: \`buncargo ports pin <offset>\` in that checkout.`,
		);
	}

	// Claims that share a project name share one database.
	for (const [projectName, holders] of sharedProjectNameClaims(claims)) {
		report.issue(
			`Compose project ${projectName} is used by ${holders.join(" and ")}, so they share its containers and volumes. Give one its own projectPrefix and start it once, or release the claims of one that no longer runs under it: \`buncargo ports release --root <path>\`.`,
		);
	}
}

/** The sweep's result, or undefined when the runtime is down or it failed. */
async function checkOrphanedContainers(
	report: DoctorReport,
	env: DevEnv,
	runtime: ContainerRuntimeAdapter,
	reachable: Reachable,
): Promise<SweepResult | undefined> {
	const listed = reachable.get(runtime.name);
	if (!listed) return undefined;
	try {
		// The runs it reads are doctor's shared ones (`readRunsAndLiveness`).
		const result = await sweepOrphanedContainers({
			runtimes: [listedAdapter(listed)],
			except: { projectName: env.projectName, root: env.root },
		});
		for (const stack of result.swept) report.note(describeSwept(stack));
		for (const failure of result.failed) {
			report.issue(
				`Could not remove ${failure.projectName} (${failure.root}): ${failure.error}`,
			);
		}

		// Not this user's to remove: another user's buncargo on a shared
		// daemon, or state that was wiped. Said, never touched.
		for (const stack of result.foreign) {
			report.warn(
				`${stack.projectName} (${stack.root || "no checkout recorded"}, ${stack.runtime}) is not in this user's runs or port claims, and ${stack.reason}. It belongs to another user's buncargo or to wiped state, so it is left alone. If it is orphaned, remove it by hand: ${stack.command}`,
			);
		}

		// Same project name from another checkout, still owned: a run in a
		// worktree that resolved to this project's identity. It survived the
		// sweep, so somebody is using it. Say who, because the fix is to go and
		// stop that run, not to guess.
		const foreignRoots = new Set(
			result.remaining
				.filter(
					(group) =>
						group.projectName === env.projectName &&
						group.root &&
						!sameCheckoutPath(group.root, env.root),
				)
				.map((group) => group.root),
		);
		for (const root of foreignRoots) {
			const owner = result.runs.find(
				(run) => run.root === root && run.projectName === env.projectName,
			);
			let who = "no run on record";
			if (owner) {
				const state = result.liveSessions.has(owner.sessionId)
					? `, running as pid ${owner.pid}`
					: ", finished and being held";
				who = `${owner.worktree ?? "the main checkout"}${state}`;
			}
			report.issue(
				`Containers labeled ${env.projectName} belong to ${root} (${who})`,
			);
		}
		return result;
	} catch (error) {
		report.fromError(error);
		return undefined;
	}
}

/**
 * What `doctor` says about the volumes `buncargo prune` would propose, or
 * undefined when there are none. Never removes one: a volume is a database,
 * and only a confirmed `prune` takes it.
 */
export async function prunableVolumesNote(
	runtimes: readonly ContainerRuntimeAdapter[],
	containers: readonly BuncargoContainer[],
	runs: readonly RunEntry[],
): Promise<string | undefined> {
	if (runtimes.length === 0) return undefined;
	const reports = await readVolumeReports(runtimes, {
		claims: () => readAllOffsetClaims(),
		containers,
		runs,
	});
	const orphaned = orphanedVolumes(reports ?? []);
	if (orphaned.length === 0) return undefined;

	const size = describeVolumeSize(
		orphaned.map((volume) => volume.name),
		await readVolumeSizes(runtimes, orphaned),
	);
	return `${plural(orphaned.length, "volume")} of deleted checkouts (${size}) can be reclaimed. Review them with \`buncargo prune --dry-run\`; removing them destroys their data.`;
}

/**
 * The sizes of the runtimes that hold one of `volumes`. A runtime that fails
 * to answer measures nothing: the size only enriches the note.
 */
async function readVolumeSizes(
	runtimes: readonly ContainerRuntimeAdapter[],
	volumes: readonly BuncargoVolume[],
): Promise<Map<string, number>> {
	const holding = runtimes.filter((runtime) =>
		volumes.some((volume) => volume.runtime === runtime.name),
	);
	const sizes = await Promise.all(
		holding.map((runtime) =>
			runtime.volumeSizes().catch(() => new Map<string, number>()),
		),
	);
	return new Map(sizes.flatMap((map) => [...map]));
}

/** "1.3 GB", "1.3 GB, 2 of unknown size", or "size unknown". */
function describeVolumeSize(
	names: readonly string[],
	sizes: ReadonlyMap<string, number>,
): string {
	const measured = names.flatMap((name) => {
		const bytes = sizes.get(name);
		return bytes === undefined ? [] : [bytes];
	});
	if (measured.length === 0) return "size unknown";
	const total = formatBytes(measured.reduce((sum, bytes) => sum + bytes, 0));
	const unknown = names.length - measured.length;
	return unknown === 0 ? total : `${total}, ${unknown} of unknown size`;
}

/** Decimal units, as Docker prints them. */
function formatBytes(bytes: number): string {
	const units = ["B", "kB", "MB", "GB", "TB"];
	let value = bytes;
	let unit = 0;
	while (value >= 1000 && unit < units.length - 1) {
		value /= 1000;
		unit += 1;
	}
	const digits = unit === 0 ? 0 : 1;
	return `${value.toFixed(digits)} ${units[unit]}`;
}

/**
 * The containers still standing on each reachable runtime: the swept one's
 * from what the sweep left, the others' from doctor's one listing.
 */
function standingContainers(
	reachable: Reachable,
	swept: SweepResult | undefined,
): BuncargoContainer[] {
	return [...reachable.values()].flatMap(({ runtime, containers }) =>
		swept?.answered.includes(runtime.name)
			? swept.remaining
					.filter((group) => group.runtime === runtime.name)
					.flatMap((group) => group.containers)
			: buncargoContainersOf(containers, runtime.name),
	);
}

async function checkPrunableVolumes(
	report: DoctorReport,
	reachable: Reachable,
	swept: SweepResult | undefined,
	runs: readonly RunEntry[],
): Promise<void> {
	try {
		const warning = await prunableVolumesNote(
			[...reachable.values()].map((listed) => listed.runtime),
			standingContainers(reachable, swept),
			runs,
		);
		if (warning) report.warn(warning);
	} catch (error) {
		report.issue(`Could not read volumes: ${getErrorMessage(error)}`);
	}
}

/**
 * What doctor says about named hosts outside loopback mode, where the daemon
 * and its CA are not in use and so not a fault: off says so, and tailscale
 * mode checks what it needs instead. Undefined in loopback mode.
 */
async function namedHostsModeReport(
	mode: HostsMode,
	deps: TailscaleServeDeps,
	user: { name: string; uid: number; platform: NodeJS.Platform },
): Promise<
	{ notes: string[]; warnings: string[]; issues: string[] } | undefined
> {
	return typedSwitch(mode, {
		loopback: () => undefined,
		off: () => ({
			notes: [
				"Named hosts are off (BUNCARGO_HOSTS=0 or CI): apps use http://localhost:port",
			],
			warnings: [],
			issues: [],
		}),
		tailscale: async () => {
			const sweep = await sweepTailscaleServe(deps);
			const diagnosis = await diagnoseTailscaleHosts(deps, user);
			return {
				notes: [...sweep.removed, ...diagnosis.notes],
				warnings: diagnosis.warnings,
				issues: [...sweep.failures, ...diagnosis.issues],
			};
		},
	});
}

async function checkNamedHosts(
	report: DoctorReport,
	env: DevEnv,
	fixed: { issues: HostsFixIssue[] } | undefined,
): Promise<void> {
	if (!env.hosts) return;
	for (const warning of env.hosts.warnings ?? []) report.warn(warning);
	// What a fix just tried and reported is not said a second time.
	const reported = new Set(fixed?.issues.map((issue) => issue.kind));
	const identity = invokingUserIdentity();
	const hasOverlay = env.hosts.plan.some((entry) => entry.overlay?.length);
	const mode = profileHostsMode(env.hosts.requireLocalHttps);
	if (env.hosts.requireLocalHttps && mode === "off") {
		report.issue(
			"This profile requires local HTTPS. Unset BUNCARGO_HOSTS=0 and run outside CI.",
		);
		return;
	}
	const other = await namedHostsModeReport(mode, tailscaleServeDeps(), {
		name: identity.user,
		uid: identity.uid,
		platform: process.platform,
	});
	if (other) {
		for (const note of other.notes) report.note(note);
		for (const warning of other.warnings) report.warn(warning);
		for (const issue of other.issues) report.issue(issue);
		if (hasOverlay && mode === "tailscale") {
			report.warn(
				"app.overlay only injects scripts through the local hostsd proxy and is ignored in Tailscale mode.",
			);
		}
		return;
	}
	// Every run checks this before anything else, so nothing below reaches it.
	if (hasDeclinedHosts()) {
		if (env.hosts.requireLocalHttps) {
			report.issue(
				"This profile requires local HTTPS. Run `buncargo hosts install` to enable it.",
			);
			return;
		}
		report.note(
			"Named hosts were declined on this machine: apps use http://localhost:port. Run `buncargo hosts install` to enable them.",
		);
		return;
	}
	const health = await readHostsDaemonHealth();
	if (health) {
		report.note("Named-hosts daemon is healthy");
		if (
			hasOverlay &&
			!health.outdated &&
			health.protocol < OVERLAY_HOSTS_PROTOCOL
		) {
			report.warn(
				`Named-hosts daemon (protocol ${health.protocol}) does not support app.overlay. Run \`buncargo hosts install\` to update it.`,
			);
		}
		const hijack = await describeLoopbackHijack();
		if (hijack) report.issue(`Named-hosts: ${hijack}`);
	} else if (!reported.has("daemon") && !reported.has("service")) {
		report.issue(
			"Named-hosts daemon is not running. Run `buncargo hosts install` or `buncargo doctor --fix`.",
		);
	}
	if (!isCaTrusted() && !reported.has("ca")) {
		report.issue(
			"Named-hosts CA is not trusted. Run `buncargo hosts install`.",
		);
	}
	for (const warning of browserTrustWarnings(getCaPath())) report.warn(warning);
	const staleService = describeStaleHostsService();
	if (staleService && !reported.has("service")) {
		report.issue(staleService);
	}
	const hostRoutes = (await loadHostRoutes({ strict: true })).filter((route) =>
		isRouteLive(route),
	);
	const routeNoun = hostRoutes.length === 1 ? "route" : "routes";
	report.note(
		hostRoutes.length === 0
			? "Named-hosts route registry is empty"
			: `Named-hosts registry has ${hostRoutes.length} live ${routeNoun}`,
	);
	reportDaemonRouteGap(report, health, hostRoutes);
}

/**
 * The registry and the daemon disagreeing has no symptom of its own: both
 * halves look fine, and only the browser sees the 404.
 */
function reportDaemonRouteGap(
	report: DoctorReport,
	health: ProxyHealth | undefined,
	registered: Array<{ hostname: string }>,
): void {
	if (!health) return;
	if (health.outdated) {
		report.issue(`Named-hosts: ${OUTDATED_DAEMON_MESSAGE}`);
		return;
	}

	const missing = unservedHostnames(
		health,
		registered.map((route) => route.hostname),
	);
	if (missing.length > 0) {
		report.issue(
			`Named-hosts daemon is not serving ${missing.join(", ")}, which the registry lists. Run \`buncargo doctor --fix\`.`,
		);
	}

	const age = reloadAge(health);
	if (age.stalled) {
		report.issue(
			`Named-hosts daemon has not refreshed its routes in ${age.seconds}s. Run \`buncargo hosts install\` to restart it.`,
		);
	}
}

/**
 * Bring the project's runtime up rather than only reporting that it is down,
 * with the same preflight `dev` runs, so a failure carries that runtime's own
 * remediation instead of a copy that could drift. Auto-start is off in CI,
 * where it degrades to the message.
 */
async function checkSelectedRuntime(
	report: DoctorReport,
	runtime: ContainerRuntimeAdapter,
	reachable: Reachable,
	fix: boolean,
): Promise<void> {
	if (reachable.has(runtime.name)) return;
	try {
		// Without --fix only the diagnosis: not running, or running and hung.
		await runtime.ensureRunning(
			fix
				? { forceRestartUnresponsive: true }
				: { autoStart: false, verbose: false, timeoutMs: 5000 },
		);
		report.note(
			fix
				? `${runtime.displayName} was down and has been started`
				: `${runtime.displayName} is reachable`,
		);
		const listed = await listContainers(runtime);
		if (listed) reachable.set(runtime.name, listed);
	} catch (error) {
		const message = getErrorMessage(error);
		report.issue(
			fix || message.includes("doctor --fix")
				? message
				: `${message} \`buncargo doctor --fix\` starts it.`,
		);
	}
}

/**
 * Say how many runs are registered, and how many of those have ended and
 * only hold their containers for reuse. A report, not a cleanup: the sweep
 * retires what is finished.
 */
async function checkRunRegistry(
	report: DoctorReport,
	root: string | undefined,
	registry: Registry,
): Promise<void> {
	try {
		if (registry.error) throw new Error(registry.error);
		const { runs } = registry;
		const live = runs.filter(registry.alive);
		const active = live.length;
		const held = runs.length - active;
		report.note(`${plural(active, "active run")}, ${held} held for reuse`);

		// A service down under a live run: its apps fail on their next query.
		// Another checkout's is said, but is not this checkout's failure.
		for (const run of live) {
			for (const service of run.services) {
				if (!service.problem) continue;

				const line = `${run.projectName} (${run.root}): ${service.problem.detail}`;
				if (root && sameCheckoutPath(run.root, root)) report.issue(line);
				else report.warn(line);
			}
		}

		// Who stopped this checkout's containers lately, for the shutdown
		// nobody remembers.
		if (root) {
			const recent = readRemovals()
				.filter((candidate) => sameCheckoutPath(candidate.root, root))
				.slice(-3);
			for (const record of recent) {
				report.note(`Recent: ${describeRemoval(record)}`);
			}
		}
	} catch (error) {
		report.issue(`Could not read the run registry: ${getErrorMessage(error)}`);
	}
}

/**
 * Report the menu bar app, and never install it: it is optional, and a
 * `--fix` pass must not start a download nobody asked for.
 */
function checkMenuBarApp(report: DoctorReport): void {
	if (!isBarSupported()) return;
	const installed = readInstalledBarInfo();
	if (installed) {
		// An app that cannot read the registry shows an empty menu, which reads
		// as a broken `dev`. That is an issue, not a note.
		if (installed.registryVersion < REGISTRY_VERSION) {
			report.issue(
				`BuncargoBar ${installed.version ?? ""} reads runs.json v${installed.registryVersion}, buncargo writes v${REGISTRY_VERSION} — run \`buncargo bar update\``,
			);
			return;
		}
		report.note(
			`BuncargoBar installed (${installed.path}${installed.version ? `, ${installed.version}` : ""})`,
		);
		return;
	}
	report.note(
		barDecline.has()
			? "BuncargoBar declined — `buncargo bar install` adds it"
			: "BuncargoBar not installed — `buncargo bar install` adds it",
	);
}

function checkLinks(
	report: DoctorReport,
	env: DevEnv,
	registry: Registry,
): void {
	const linksConfig = internalsOf(env).config.links;
	if (!linksConfig || Object.keys(linksConfig).length === 0) return;

	let inspections: ReturnType<typeof resolveLinksFromRuns>["inspections"];
	try {
		if (registry.error) throw new Error(registry.error);
		const liveRuns = registry.runs.filter(registry.alive);
		({ inspections } = resolveLinksFromRuns(env.root, linksConfig, liveRuns));
	} catch (error) {
		report.issue(`Could not inspect links: ${getErrorMessage(error)}`);
		return;
	}

	const issues = linkStartupIssues(inspections);
	for (const item of inspections) {
		typedSwitch(item.status, {
			linked: () => {
				if (!item.link) return;
				report.note(
					`Link "${item.name}" -> ${item.link.projectName} (${item.link.root})`,
				);
			},
			disabled: () => {
				report.note(`Link "${item.name}" disabled by profile`);
			},
			ambiguous: () => {},
			"not-running": () => {
				if (item.required || item.pinMissing || item.pinProjectMismatch) return;
				report.note(
					`Link "${item.name}" (${item.project}) not running (optional)`,
				);
			},
			"missing-endpoints": () => {
				if (item.required || !item.link) return;
				const missing = [...item.missingApps, ...item.missingServices].join(
					", ",
				);
				report.warn(
					`Link "${item.name}" (${item.link.root}) is missing ${missing}`,
				);
			},
		});
	}
	for (const warning of issues.warnings) report.warn(warning);
	for (const error of issues.errors) report.issue(error);
}

/** The environment doctor checks: the config's, or `--profile`'s. */
async function loadDoctorEnv(profile: string | undefined): Promise<DevEnv> {
	// Inspect-only: the checkout files check reports their state instead.
	const env = await loadDevEnv({ syncCheckoutFiles: false });
	if (profile === undefined) return env;

	const profiles = env.profiles ?? {};
	if (!Object.hasOwn(profiles, profile)) {
		const { message, hint } = describeUnknownProfile(profile, profiles);
		throw new CliError(message, [hint]);
	}
	const internals = internalsOf(env);
	return internals.activeProfile === profile
		? env
		: await loadDevEnv({ profile, syncCheckoutFiles: false });
}

async function doctor(
	fix: boolean,
	profile: string | undefined,
): Promise<number> {
	const report = new DoctorReport();

	// The config is read first because it can point either runtime at a binary
	// off `PATH`, which the probe below has to use or it reports a false "down".
	let env: DevEnv | undefined;
	try {
		env = await loadDoctorEnv(profile);
	} catch (error) {
		// An unknown profile is a bad argument, not a finding.
		if (error instanceof CliError) throw error;
		report.issue(`Could not load dev config: ${getErrorMessage(error)}`);
	}
	if (profile !== undefined && env) report.note(`Profile ${profile}`);

	// Each runtime listed once, and every check below reads this answer; the
	// registry too, read beside it.
	const [reachable, registry] = await Promise.all([
		listReachable(
			containerRuntimeCandidates({
				runtime: env?.containerRuntime,
				binary: env?.containerRuntimeBinary,
			}),
		),
		readRegistry(),
	]);
	// With no services the runtime is nobody's concern here: `dev` starts
	// without it, so neither its state nor starting it belongs in the report.
	const containers = usesContainers(env);
	if (containers) {
		for (const { runtime } of reachable.values()) {
			report.note(`${runtime.displayName} is reachable`);
		}
	}

	// Only the runtime this project selected has to be up; another one being
	// down is not a problem for it, and starting it would be wrong.
	const selected = env
		? containerRuntimeForEnv(env)
		: getContainerRuntimeAdapter("docker");
	if (containers) await checkSelectedRuntime(report, selected, reachable, fix);

	// Repairs run before the checks, so the report describes the machine as
	// the fix left it; a check ahead of its repair would report one problem as
	// both fixed and broken.
	const hostsFix =
		fix && profileHostsMode(env?.hosts?.requireLocalHttps) === "loopback"
			? await doctorFixHosts()
			: undefined;
	for (const line of hostsFix?.fixed ?? []) report.note(line);
	for (const issue of hostsFix?.issues ?? []) report.issue(issue.message);

	let swept: SweepResult | undefined;
	if (env) {
		report.note(
			`Port offset ${env.portOffset} from ${env.portOffsetProvenance}`,
		);

		const runPortAndContainerChecks = async (target: DoctorReport) => {
			// Its ports are another checkout's: their owners say nothing about it.
			if (env.portOffsetProvenance === "unallocated") {
				target.warn(unallocatedPortsMessage(env.root));
			} else {
				const { root } = env;
				const liveRuns = registry.runs
					.filter(registry.alive)
					.filter((run) => sameCheckoutPath(run.root, root));
				await checkPortOwnership(
					target,
					env,
					selected,
					reachable,
					liveRuns,
					fix,
				);
			}
			// Also without services: these cover the machine (another project's
			// container on a port of ours, stacks no run owns), and say nothing
			// when the runtime is down; only the runtime's own checks need services.
			return checkOrphanedContainers(target, env, selected, reachable);
		};

		const runSetupAndProfileChecks = async (target: DoctorReport) => {
			const results = await checkSetupChecks(target, env, reachable);
			if (profile === undefined) await checkOtherProfiles(target, env, results);
		};

		if (fix) {
			swept = await runPortAndContainerChecks(report);
			await checkNamedHosts(report, env, hostsFix);
			checkLinks(report, env, registry);
			await runSetupAndProfileChecks(report);
		} else {
			// Read-only checks are independent; buffer each phase and merge in
			// original order so output stays deterministic while probes overlap.
			const portsReport = new DoctorReport();
			const hostsReport = new DoctorReport();
			const setupReport = new DoctorReport();
			const [sweptResult] = await Promise.all([
				runPortAndContainerChecks(portsReport),
				checkNamedHosts(hostsReport, env, hostsFix),
				runSetupAndProfileChecks(setupReport),
			]);
			swept = sweptResult;
			report.merge(portsReport);
			report.merge(hostsReport);
			checkLinks(report, env, registry);
			report.merge(setupReport);
		}
	}

	const current = afterSweep(registry, swept);
	const registryReport = new DoctorReport();
	const volumesReport = new DoctorReport();
	await Promise.all([
		checkRunRegistry(registryReport, env?.root, current),
		checkPrunableVolumes(volumesReport, reachable, swept, current.runs),
	]);
	report.merge(registryReport);
	report.merge(volumesReport);
	checkMenuBarApp(report);
	checkFileTable(report);
	checkOffsetClaims(report);

	report.print();
	return report.issues.length > 0 ? 1 : 0;
}

export const doctorCommand = defineCommand({
	spec: {
		name: "doctor",
		summary: "Check Docker, port owners, lockfile, hosts, and orphans",
		flags: {
			fix: {
				kind: "boolean",
				description:
					"Repair what it can: the named-hosts daemon, CA trust, stale routes, port owners",
			},
			profile: {
				kind: "string",
				value: "<name>",
				description:
					"Check that profile's apps, integrations and secrets scopes (default: the profile named default)",
			},
		},
	},
	exits: { ...BASE_EXITS, 1: "an issue was found, or an unknown profile" },
	// One read of runs.json, the process table and the Node installs for
	// every check (`read-scope.ts`).
	run: ({ values }) => shareReads(() => doctor(values.fix, values.profile)),
});
