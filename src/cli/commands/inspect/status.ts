import { readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { getErrorMessage, mapValues, typedSwitch } from "hanzio";
import {
	buncargoContainersOf,
	type ContainerRuntimeAdapter,
	containerRuntimeForEnv,
	isRuntimeUp,
	portOwnersOf,
} from "../../../container-runtime";
import { isInsecureRemoteUrl } from "../../../core/app-url";
import { sameCheckoutPath } from "../../../core/canonical-path";
import {
	checkSlotStatus,
	formatCheckSlotHolder,
} from "../../../core/check-slots";
import { readEnvOverrides } from "../../../core/env-overrides";
import { resolveLinksFromRuns } from "../../../core/links";
import { describeStrayLoopbackUrl } from "../../../core/loopback-env";
import {
	classifyPortOccupant,
	createPortOwnerSnapshotAsync,
	formatPortOwner,
	withBindProbe,
} from "../../../core/process";
import {
	isSessionLogDir,
	listRunLogDirs,
	readLogLines,
} from "../../../core/process/app-logs";
import { createErrorFilter } from "../../../core/process/run-output";
import { shareReads } from "../../../core/read-scope";
import { describeRemoval, readRemovals } from "../../../core/removal-log";
import {
	type RunAppEntry,
	type RunEntry,
	type RunSeedEntry,
	readRunsAndLiveness,
} from "../../../core/run-registry";
import { cliName } from "../../../core/runtime-flags";
import { plural } from "../../../core/style";
import { internalsOf } from "../../../environment";
import type {
	AnyDevEnvironment,
	BuncargoContainer,
	LinkInspection,
	PortContainerOwner,
} from "../../../types";
import { BASE_EXITS, defineCommand } from "../../command-spec";
import {
	leftOutApps,
	planLateStart,
	runsThatCanStart,
} from "../../dev-late-start";
import { formatSeconds } from "../../duration";
import type { StartableAppJson, StatusJson } from "../../json-documents";
import * as log from "../../log";
import { strayLoopbackUrls } from "../../stray-loopback";
import { loadLiveEnv } from "../load-env";
import { warmVerdict } from "../wait";

/**
 * `buncargo status` shows this checkout's containers, ports, hosts, tunnels and
 * runs. `--json` is the same snapshot as one object, so a script or an agent
 * reads it instead of hunting ports out of logs and `docker ps`.
 */
export const statusCommand = defineCommand({
	spec: {
		name: "status",
		summary: "Show this project's containers, ports, and tunnels",
		flags: {
			json: { kind: "boolean", description: "One JSON document on stdout" },
			fast: {
				kind: "boolean",
				description:
					"Skip container listing, port probing and log error scanning for instant status",
			},
		},
	},
	exits: BASE_EXITS,
	json: "StatusJson (--json)",
	run: async ({ values }) => {
		// Loading the environment and the status itself both read runs.json.
		const status = await shareReads(() => readStatus(values));

		if (values.json) log.line(JSON.stringify(status, null, 2));
		else printStatus(status);

		return 0;
	},
});

const RECENT_ERROR_TAIL_BYTES = 64 * 1024;
const MAX_RECENT_ERRORS = 10;

const WARM_STATUS = {
	warmed: "warmed",
	pending: "warming",
	failed: "failed",
	"no-warm": "none",
	down: "none",
} as const;

/** The last error lines of the newest live run's app logs, else the last run's. */
function readRecentErrors(
	root: string,
	runs: readonly RunEntry[],
): { app: string; time: string; text: string }[] {
	const dirs = listRunLogDirs(root);
	const [newest] = runs.toSorted((a, b) =>
		b.startedAt.localeCompare(a.startedAt),
	);
	const dir =
		dirs.findLast(
			(entry) => newest && isSessionLogDir(entry, newest.sessionId),
		) ?? dirs.at(-1);
	if (!dir) return [];

	let files: string[];
	try {
		files = readdirSync(dir).filter((name) => name.endsWith(".log"));
	} catch {
		return [];
	}
	const errors: { app: string; time: string; text: string }[] = [];
	for (const file of files) {
		try {
			const { lines } = readLogLines(join(dir, file), undefined, {
				tailBytes: RECENT_ERROR_TAIL_BYTES,
			});
			const app = basename(file, ".log");
			const isError = createErrorFilter();
			for (const line of lines) {
				if (isError(line.text)) errors.push({ app, ...line });
			}
		} catch {
			// It rotated since the listing.
		}
	}
	return errors
		.sort((a, b) => a.time.localeCompare(b.time))
		.slice(-MAX_RECENT_ERRORS);
}

/** Up as far as the run knows: starting counts, reused from another run too. */
function isAppUp(app: Pick<RunAppEntry, "status">): boolean {
	return (
		app.status === "ready" ||
		app.status === "starting" ||
		app.status === "reused"
	);
}

/** `--fast`: the ports this checkout's live runs record, probing none. */
function recordedPorts(
	env: AnyDevEnvironment,
	runs: readonly RunEntry[],
): StatusJson["ports"] {
	const holders = new Map<number, string>();
	for (const run of runs) {
		const ready = run.services.filter((service) => service.status === "ready");
		for (const { port } of [...run.apps.filter(isAppUp), ...ready]) {
			if (port !== undefined) holders.set(port, `run pid ${run.pid}`);
		}
	}
	return mapValues(env.ports, (port): StatusJson["ports"][string] => {
		const owner = holders.get(port) ?? null;
		return { port, state: owner ? "ours" : "free", owner };
	});
}

const PORT_STATE = {
	free: "free",
	fail: "foreign",
	reuse: "ours",
	kill: "ours",
} as const;

/** Who holds each port, and where the next run moves an unclaimed block. */
async function probePorts(
	env: AnyDevEnvironment,
	runtime: ContainerRuntimeAdapter,
	containers: Map<number, PortContainerOwner>,
	runs: readonly RunEntry[],
): Promise<Pick<StatusJson, "ports" | "plannedOffset">> {
	const isUnclaimed = env.portOffsetProvenance === "hash";
	const envPorts = Object.values(env.ports);
	const snapshot = await createPortOwnerSnapshotAsync({
		runtime,
		// `planPortOffset` probes shifted blocks beyond `env.ports` while the
		// offset is an unprobed hash, so these ports are not all of them then.
		ports: isUnclaimed ? undefined : envPorts,
		cwdPorts: envPorts,
		containers,
		likelyPids: runs.flatMap((run) => run.apps.flatMap((app) => app.pid ?? [])),
	});
	const ownerOf = withBindProbe((port) => snapshot.owner(port));
	const ports = mapValues(env.ports, (port) => {
		const owner = ownerOf(port);
		const action = classifyPortOccupant(owner, {
			root: env.root,
			projectName: env.projectName,
			runtime: runtime.name,
		});
		return {
			port,
			state: PORT_STATE[action],
			owner: owner ? formatPortOwner(port, owner) : null,
		};
	});
	if (!isUnclaimed) return { ports };

	// Before a run has persisted its block, the offset shown is the unprobed
	// hash: say so when the next run would move it, or an agent tests ports
	// nothing will listen on.
	try {
		const planned = internalsOf(env).planPortOffset(ownerOf).offset;
		const plannedOffset = describePlannedOffset({
			offset: env.portOffset,
			planned,
			ports,
		});
		return { ports, plannedOffset };
	} catch {
		// No free block at all: `dev` takes back an idle one, or names the holders.
		return { ports };
	}
}

async function readStatus(options: {
	json: boolean;
	fast: boolean;
}): Promise<StatusJson> {
	// As `env` and `url` see it: named URLs once the daemon serves this
	// checkout's run, rather than a read-only load that never activates them.
	const env = await loadLiveEnv();
	const runtime = containerRuntimeForEnv(env);
	// With no services `dev` never reaches the runtime, so neither does status.
	const usesContainers = Object.keys(env.services).length > 0;

	// One listing of the runtime answers both who holds each port and which
	// containers this checkout has.
	const [listing, { live: allLiveRuns }] = await Promise.all([
		usesContainers && !options.fast
			? readContainerListing(runtime)
			: { inventory: [], portOwners: new Map<number, PortContainerOwner>() },
		readRunsAndLiveness().catch(() => ({ live: [] })),
	]);
	const runs = allLiveRuns.filter((run) =>
		sameCheckoutPath(run.root, env.root),
	);
	const { ports, plannedOffset } = options.fast
		? { ports: recordedPorts(env, runs), plannedOffset: undefined }
		: await probePorts(
				env,
				runtime,
				// Empty after a failed listing, so the snapshot does not ask for the
				// same listing again.
				"inventory" in listing ? listing.portOwners : new Map(),
				runs,
			);

	const isRunning = () => {
		// Without services only `--json` asks, for scripts that read it; the
		// printed status leaves the runtime out.
		if (!usesContainers)
			return options.json && !options.fast && isRuntimeUp(runtime);
		if (options.fast) return runs.some((run) => run.services.length > 0);
		// A runtime that listed its containers is running; an unreachable daemon
		// error already proves it is down without spawning a second probe.
		if ("inventory" in listing) return true;
		return !isUnreachableRuntimeError(listing.error) && isRuntimeUp(runtime);
	};

	const canStart = new Set(runsThatCanStart(runs));

	// The public URLs the live runs publish, one per name: each run's tunnels,
	// which close with it, and the URLs its apps printed.
	const publicUrls = new Map(
		runs
			.flatMap((run) => [...run.apps, ...run.services])
			.flatMap(({ name, publicUrl }) =>
				publicUrl === undefined ? [] : [[name, publicUrl] as const],
			),
	);

	const { inspections: linkInspections, links: resolvedLinks } =
		resolveLinksFromRuns(env.root, internalsOf(env).config.links, allLiveRuns);
	const recentErrors = options.fast ? [] : readRecentErrors(env.root, runs);

	return {
		// First: what an agent reads `status` for, and `| head` keeps the top.
		// The live runs of this checkout, with each app's status, pid and URL,
		// and `degraded` while a service container is down under it.
		runs: runs.map((run) => ({
			...run,
			apps: run.apps.map((app) => ({
				...app,
				// The registry retains the last pid to reject late updates after a stop.
				...(app.status === "stopped"
					? { pid: undefined, processIdentity: undefined }
					: {}),
				warmStatus: WARM_STATUS[warmVerdict(app, new Set()).kind],
			})),
			health: runHealth(run),
			startable: canStart.has(run)
				? startableIn(env, run, {
						// One another run lists is not left out: it runs there.
						elsewhere: new Set(
							runs
								.filter((other) => other !== run)
								.flatMap((other) => other.apps.map((app) => app.name)),
						),
						// With several, `restart` must be told which run starts it.
						pickRun: canStart.size > 1,
					})
				: [],
		})),
		project: env.projectName,
		root: env.root,
		portOffset: env.portOffset,
		portMode: env.portMode,
		portOffsetProvenance: env.portOffsetProvenance,
		plannedOffset,
		usesContainers,
		composeFile: env.composeFile,
		runtime: { name: runtime.name, running: isRunning() },
		checkSlots: checkSlotStatus(process.env),
		ports,
		urls: env.urls,
		loopbackUrls: env.loopbackUrls,
		containers:
			"inventory" in listing
				? listing.inventory
						.filter((item) => item.project === env.projectName)
						.map((item) => ({
							service: item.service || item.name,
							name: item.name,
							status: item.status,
						}))
				: { error: listing.error },
		hosts: env.hosts
			? {
					mode: env.hosts.mode,
					tld: env.hosts.tld,
					active: env.hosts.active,
					plan: env.hosts.plan.map((entry) => ({
						hostname: entry.hostname,
						targetPort: entry.targetPort,
					})),
					// Tailscale mode: each app Tailscale serves, by name.
					tailscaleUrls: env.hosts.tailscaleUrls,
				}
			: null,
		tunnels: [...publicUrls].map(([name, publicUrl]) => ({ name, publicUrl })),
		// Who stopped or removed this checkout's containers lately: the trace
		// for a service that went away with no error.
		recentStops: readRemovals()
			.filter((record) => sameCheckoutPath(record.root, env.root))
			.slice(-RECENT_STOPS)
			.map((record) => ({ ...record, description: describeRemoval(record) })),
		...(recentErrors.length > 0 ? { recentErrors } : {}),
		// `buncargo env set` keys, applied to every run of this checkout. Names
		// only: one may hide a secret; `env --get KEY` reads a value.
		envOverrides: Object.keys(readEnvOverrides(env.root)),
		links: [...linkInspections],
		strayLoopbackUrls: strayLoopbackUrls(env, resolvedLinks).map((stray) => ({
			...stray,
			message: describeStrayLoopbackUrl(stray),
		})),
	};
}

function isUnreachableRuntimeError(error: string): boolean {
	return /cannot connect|connection refused|is the docker daemon running|no such file|enoent|not running|stopped|failed to connect|unable to connect/i.test(
		error,
	);
}

/**
 * The runtime's buncargo containers and the ports its containers hold, from
 * one listing, or why it could not say.
 */
async function readContainerListing(runtime: ContainerRuntimeAdapter): Promise<
	| {
			inventory: BuncargoContainer[];
			portOwners: Map<number, PortContainerOwner>;
	  }
	| { error: string }
> {
	try {
		const listed = await runtime.containers();
		return {
			inventory: buncargoContainersOf(listed, runtime.name),
			portOwners: portOwnersOf(listed, runtime.name),
		};
	} catch (error) {
		return { error: getErrorMessage(error) };
	}
}

/**
 * The apps `run` (one of {@link runsThatCanStart}) left out and can start,
 * leaving out those `elsewhere` runs: each with what it brings and the
 * command that starts it.
 */
export function startableIn(
	config: Pick<AnyDevEnvironment, "apps" | "services">,
	run: Pick<RunEntry, "apps" | "services" | "sessionId">,
	options: { elsewhere: ReadonlySet<string>; pickRun: boolean },
): StartableAppJson[] {
	const running = new Set(run.apps.map((app) => app.name));
	const services = new Set(run.services.map((service) => service.name));
	const runFlag = options.pickRun ? ` --run=${run.sessionId}` : "";
	const leftOut = leftOutApps(config.apps, running).filter(
		(name) => !options.elsewhere.has(name),
	);
	return leftOut.map((name) => {
		const plan = planLateStart(config, { running, services }, name);
		return {
			name,
			apps: Object.keys(plan.apps),
			missingServices: plan.missingServices,
			command: `${cliName()} restart ${name}${runFlag}`,
		};
	});
}

/** How many of this checkout's removal records `status` shows. */
const RECENT_STOPS = 5;

/** `degraded` while any service of the run has a problem its watch recorded. */
export function runHealth(run: Pick<RunEntry, "services">): "ok" | "degraded" {
	return run.services.some((service) => service.problem) ? "degraded" : "ok";
}

/**
 * Where the next `dev` will move an unclaimed block, and why, or undefined
 * when it keeps this one. The reason is the first port of this block another
 * process holds.
 */
export function describePlannedOffset(input: {
	offset: number;
	planned: number;
	ports: Record<string, { port: number; state: string; owner: string | null }>;
}): { offset: number; reason: string } | undefined {
	if (input.planned === input.offset) return undefined;
	const taken = Object.entries(input.ports).find(
		([, port]) => port.state === "foreign",
	);
	const reason = taken
		? `${taken[0]}: ${taken[1].owner ?? `port ${taken[1].port} is in use`}`
		: "another checkout claims this block";
	return { offset: input.planned, reason };
}

/**
 * The run's seed (`RunEntry.seed`) on one line: running for how long, or how
 * it ended and how long it took, and the restart a rerun followed.
 */
export function seedStatusLine(seed: RunSeedEntry, now: number): string {
	const rerun = seed.rerunAfter
		? `, rerun after ${seed.rerunAfter.join(", ")} restarted`
		: "";
	const took = formatSeconds(seed.durationMs ?? 0);
	const state = typedSwitch(seed.status, {
		running: () =>
			`running for ${formatSeconds(now - Date.parse(seed.startedAt))}`,
		succeeded: () => `succeeded in ${took}`,
		failed: () => `failed after ${took}; its output: ${cliName()} logs seed`,
		"not-needed": () => "not needed (seed.check found data)",
	});
	return `seed: ${state} (${seed.command}${rerun})`;
}

/**
 * One line per app of this checkout's live runs, `name  status  url`, aligned:
 * the first thing `status` prints, so `| head` shows it. Then each app a run
 * left out, `off`, with the command that starts it, and each run's seed: its
 * apps can read ready while it still fills their data.
 */
export function appStatusLines(
	runs: readonly (Pick<RunEntry, "apps" | "seed"> & {
		startable: readonly StartableAppJson[];
	})[],
	now: number,
): string[] {
	const listed = runs.flatMap((run) => run.apps);
	if (listed.length === 0) {
		return [`apps: no live run (start one with \`${cliName()} dev --detach\`)`];
	}

	const off = new Map<string, StartableAppJson>();
	for (const app of runs.flatMap((run) => run.startable)) {
		const existing = off.get(app.name);
		if (
			!existing ||
			(existing.missingServices.length > 0 && app.missingServices.length === 0)
		) {
			off.set(app.name, app);
		}
	}
	const bin = cliName();
	const apps = [
		...listed.map((app) => {
			const intentionallyStopped =
				app.status === "stopped" && app.exit === undefined;
			return {
				name: app.name,
				status: appStatusText(app),
				detail: openUrlText(app),
				stoppedHint: intentionallyStopped
					? `stopped · ${bin} restart ${app.name}`
					: undefined,
				lastStep: app.milestones?.at(-1),
			};
		}),
		...[...off.values()].map((app) => ({
			name: app.name,
			status: "off",
			detail:
				app.missingServices.length === 0
					? app.command
					: `${app.command} (starts ${app.missingServices.join(", ")} too)`,
			stoppedHint: undefined,
			lastStep: undefined,
		})),
	];

	const nameWidth = Math.max(...apps.map((app) => app.name.length));
	const statusWidth = Math.max(...apps.map((app) => app.status.length));
	const seeds = runs.flatMap((run) =>
		run.seed ? [seedStatusLine(run.seed, now)] : [],
	);
	return [
		"apps:",
		...apps.flatMap((app) => {
			const name = app.name.padEnd(nameWidth);
			const row = app.stoppedHint
				? `  ${name}  ${app.stoppedHint}`
				: `  ${name}  ${app.status.padEnd(statusWidth)}  ${app.detail ?? ""}`.trimEnd();
			const last = app.lastStep;
			if (!last) return [row];
			const atMs = Date.parse(last.at);
			const when = Number.isNaN(atMs)
				? ""
				: ` (${formatSeconds(now - atMs)} ago)`;
			const failed = last.failed ? "failed: " : "";
			return [row, `    last step: ${failed}${last.text}${when}`];
		}),
		...seeds,
	];
}

/**
 * The live runs' labelled values, `label: value`, each label once: what
 * integrations `describe` (the Functions inspector) and labelled captures.
 * One an app line already shows as its URL (the Emulator UI) is left out.
 * `--json` has them all as each run's `details`.
 */
export function runDetailLines(
	runs: readonly Pick<RunEntry, "details" | "apps">[],
): string[] {
	const shown = new Set(
		runs.flatMap((run) => run.apps.map((app) => app.openUrl)),
	);
	const seen = new Set<string>();
	const lines: string[] = [];
	for (const { label, value } of runs.flatMap((run) => run.details ?? [])) {
		if (seen.has(label) || shown.has(value)) continue;
		seen.add(label);
		lines.push(`${label}: ${value}`);
	}
	return lines.length > 0
		? ["details:", ...lines.map((line) => `  ${line}`)]
		: [];
}

/** An app's "open" URL, with its loopback one when a browser here needs that. */
function openUrlText(
	app: Pick<RunAppEntry, "openUrl" | "loopbackUrl">,
): string | undefined {
	const { openUrl, loopbackUrl } = app;
	const isRemote = openUrl !== undefined && isInsecureRemoteUrl(openUrl);
	return isRemote && loopbackUrl && openUrl !== loopbackUrl
		? `${openUrl} (local: ${loopbackUrl})`
		: openUrl;
}

/**
 * An app's state as `status` prints it: one whose process exited without
 * anyone stopping it says so, with how, rather than `stopped`.
 */
function appStatusText(app: Pick<RunAppEntry, "status" | "exit">): string {
	if (app.exit === undefined) return app.status;
	if (app.status === "stopped") return `exited (${app.exit})`;
	if (app.status === "failed") return `failed (${app.exit})`;
	return app.status;
}

function formatStatusLink(item: LinkInspection): string {
	return typedSwitch(item.status, {
		linked: () =>
			item.link
				? `${item.link.projectName} (${item.source}) ${item.link.root}`
				: `linked (${item.source})`,
		"missing-endpoints": () => {
			const missing = [...item.missingApps, ...item.missingServices].join(", ");
			const target = item.link
				? `${item.link.projectName} (${item.source}) ${item.link.root}`
				: item.project;
			return `${target} (missing: ${missing})`;
		},
		ambiguous: () =>
			`ambiguous (${item.candidates.length} running, run \`${cliName()} links pin ${item.name} <path>\`)`,
		disabled: () => "disabled (profile)",
		"not-running": () => {
			if (item.pinProjectMismatch && item.pinnedRoot) {
				return `wrong project at ${item.pinnedRoot} (running "${item.pinProjectMismatch}", expected "${item.project}")`;
			}
			if (item.pinMissing && item.pinnedRoot) {
				return `not-running (pinned path missing: ${item.pinnedRoot})`;
			}
			return item.source === "pinned" ? "not-running (pinned)" : "not-running";
		},
	});
}

/** A blank line, the title and its rows, indented. */
function printSection(title: string, rows: readonly string[]): void {
	log.line();
	log.line(title);
	for (const row of rows) log.line(`  ${row}`);
}

function printStatus(status: StatusJson): void {
	for (const line of appStatusLines(status.runs, Date.now())) log.line(line);
	for (const line of runDetailLines(status.runs)) log.line(line);

	log.line();
	log.line(`project: ${status.project}`);
	log.line(`root: ${status.root}`);
	log.line(`portOffset: ${status.portOffset} (${status.portOffsetProvenance})`);
	if (status.plannedOffset) {
		log.warn(
			`The next \`${cliName()} dev\` moves this checkout to offset ${status.plannedOffset.offset} (${status.plannedOffset.reason}), so the ports below change by ${status.plannedOffset.offset - status.portOffset}. Start the run before testing against them.`,
		);
	}
	if (status.usesContainers) {
		log.line(`composeFile: ${status.composeFile}`);
		log.line(
			`runtime: ${status.runtime.name} (${status.runtime.running ? "running" : "not running"})`,
		);
	}
	printSection(
		"ports:",
		Object.entries(status.ports).map(
			([name, { port, owner }]) => `${name}: ${port}  ${owner ?? "free"}`,
		),
	);

	if (status.usesContainers) {
		const { containers } = status;
		if ("error" in containers) {
			printSection("containers:", [`(${containers.error})`]);
		} else {
			const rows = containers.map((item) => `${item.service}: ${item.status}`);
			printSection("containers:", rows.length > 0 ? rows : ["(none)"]);
		}
	}

	if (status.hosts) {
		const { mode, active, tld, plan, tailscaleUrls } = status.hosts;
		const served =
			mode === "tailscale"
				? Object.entries(tailscaleUrls).map(
						([app, url]) => `${app}: ${url} → :${status.ports[app].port}`,
					)
				: [
						`tld: ${tld}`,
						...plan.map((entry) => `${entry.hostname} → :${entry.targetPort}`),
					];
		printSection("hosts:", [
			`mode: ${mode}`,
			`active: ${active ? "yes" : "no"}`,
			...served,
		]);
	}

	if (status.tunnels.length > 0) {
		printSection(
			"tunnels:",
			status.tunnels.map((entry) => `${entry.name}: ${entry.publicUrl}`),
		);
	}

	if (status.envOverrides.length > 0) {
		log.line();
		log.line(
			`env overrides (${cliName()} env set): ${status.envOverrides.join(", ")}`,
		);
	}

	if (status.links.length > 0) {
		printSection(
			"links:",
			status.links.map((item) => `${item.name}: ${formatStatusLink(item)}`),
		);
	}

	const slots = status.checkSlots;
	if (slots.enabled && (slots.holders.length > 0 || slots.waiting > 0)) {
		printSection(
			`check slots: ${slots.holders.length} of ${slots.capacity} taken, ${slots.waiting} waiting (this user's, in ${slots.dir})`,
			slots.holders.map(formatCheckSlotHolder),
		);
	}

	for (const stray of status.strayLoopbackUrls) log.warn(stray.message);

	for (const run of status.runs) {
		log.line();

		const health = run.health === "degraded" ? " (degraded)" : "";
		const profile = run.profile ? ` [profile: ${run.profile}]` : "";
		const liveCount = run.apps.filter(isAppUp).length;
		// Only the count: its apps are listed at the top.
		log.line(
			`run ${run.sessionId}${profile}${health}: ${plural(liveCount, "app")}`,
		);
		for (const service of run.services) {
			if (service.problem) {
				log.line(`  ${service.name}: ${service.problem.detail}`);
			}
		}
	}

	if (status.recentStops.length > 0) {
		printSection(
			"recent stops and removals:",
			status.recentStops.map((record) => record.description),
		);
	}
}
