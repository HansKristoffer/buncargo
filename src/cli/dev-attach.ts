import { existsSync, type FSWatcher, readdirSync, watch } from "node:fs";
import { basename, join } from "node:path";
import { getErrorMessage, typedSwitch } from "hanzio";
import { environmentOpenUrl } from "../core/app-url";
import { capturedByApp } from "../core/captured-values";
import { pc } from "../core/colors";
import {
	isSessionLogDir,
	LOG_EVENT_PREFIX,
	type LogFileLine,
	listRunLogDirs,
	logsRoot,
	readLogLines,
} from "../core/process/app-logs";
import {
	type AppStateDetail,
	lineLevel,
	RunOutput,
	type StartReply,
} from "../core/process/run-output";
import { DEFAULT_STOP_GRACE_MS } from "../core/process/terminate";
import {
	findRunsByRoot,
	type RunAppEntry,
	type RunEntry,
} from "../core/run-registry";
import {
	REGISTRY_FALLBACK_MS,
	watchCheckoutRuns,
} from "../core/run-registry-watch";
import type { PreparedSeed } from "../environment";
import type {
	LinkInspection,
	ResolvedApp,
	ResolvedEgressGuardConfig,
} from "../types";
import { createStopSink, STOP_EXIT, stopTarget } from "./commands/stop";
import { appActions, formatTuiInfoLines, hostsModeLabel } from "./dev-output";
import {
	awaitRestartReply,
	awaitRestartTaken,
	requestRestart,
	withdrawRestartRequest,
} from "./restart-requests";
import type { SidebarNotice } from "./tui/render";
import type { RunTui } from "./tui/run-tui";

/** Bytes read of each log file on attach, so a long run opens at once. */
const INITIAL_LOG_BYTES = 512 * 1024;
/** Reads the log files again in case `fs.watch` missed an append. */
const LOG_POLL_MS = 300;
/** Scrollback per app pane in the attached viewer (matches PTY panes). */
const ATTACHED_TAIL_LINES = 3_000;
const RESTART_TAKEN_MS = 5_000;
const RESTART_ANSWER_MS = 10_000;

/** What ended an attached TUI session: the user quit, or chose to take over here. */
export type AttachOutcome = "quit" | "takeover";

/**
 * The live buncargo run of this checkout's stack that serves every one of
 * `candidateApps` itself, the newest when several do. `undefined` when none
 * does (a server started outside buncargo, or the apps split across runs):
 * the viewer would show an app as off that something else holds.
 */
export function selectAttachableRun(
	runs: readonly RunEntry[],
	candidateApps: readonly string[],
	own: { readonly sessionId: string; readonly projectName: string },
): RunEntry | undefined {
	if (candidateApps.length === 0) return undefined;
	return runs
		.filter(
			(run) =>
				run.sessionId !== own.sessionId &&
				run.projectName === own.projectName &&
				servesApps(run, candidateApps),
		)
		.reduce<RunEntry | undefined>(
			(best, run) =>
				best === undefined || run.startedAt > best.startedAt ? run : best,
			undefined,
		);
}

/** Whether `run` runs every one of `names` itself, not reusing a server. */
function servesApps(
	run: Pick<RunEntry, "apps">,
	names: readonly string[],
): boolean {
	return names.every((name) =>
		run.apps.some(
			(app) =>
				app.name === name && app.status !== "reused" && app.pid !== undefined,
		),
	);
}

/**
 * Whether `run` took on the seed that runs once `seedApps` are ready: it
 * serves each of them itself and ran that seed, or is running or about to run
 * it, and the seed did not fail. Attaching to it then skips no seed this run
 * would run; a failed one is this run's to retry, which a takeover does.
 */
export function runTookOnSeed(
	run: Pick<RunEntry, "apps" | "seed" | "seedPlanned">,
	seedApps: readonly string[],
): boolean {
	if (!run.seed && !run.seedPlanned) return false;
	return run.seed?.status !== "failed" && servesApps(run, seedApps);
}

/**
 * Look up the live buncargo run of `root` that serves `candidateApps`, and
 * took on the seed this start would run after its apps when there is one.
 */
export async function findAttachableRun(
	root: string,
	candidateApps: readonly string[],
	own: { readonly sessionId: string; readonly projectName: string },
	seed: PreparedSeed,
): Promise<RunEntry | undefined> {
	const runs = await findRunsByRoot(root).catch((): RunEntry[] => []);
	const run = selectAttachableRun(runs, candidateApps, own);
	if (!run || seed.kind !== "after-apps") return run;
	return runTookOnSeed(run, seed.apps) ? run : undefined;
}

/** Map a `runs.json` app row into the TUI's sidebar state. */
export function attachedAppState(
	row: Pick<RunAppEntry, "status" | "exit">,
): AppStateDetail {
	return typedSwitch(row.status, {
		ready: (): AppStateDetail => ({ state: "ready" }),
		reused: (): AppStateDetail => ({ state: "ready", detail: "reused" }),
		starting: (): AppStateDetail => ({ state: "starting" }),
		stopped: (): AppStateDetail => ({
			state: "stopped",
			detail: row.exit ?? "stopped",
			restartable: true,
		}),
		failed: (): AppStateDetail => ({
			state: "failed",
			detail: row.exit ?? "failed",
			restartable: true,
		}),
	});
}

function runLabel(run: Pick<RunEntry, "pid" | "detached">): string {
	return run.detached ? `pid ${run.pid}, detached` : `pid ${run.pid}`;
}

/**
 * Sidebar status box describing the connected (or ended) buncargo instance.
 * Its lines fit the 18 columns the box has at the narrowest sidebar it gets.
 */
export function attachedRunNotice(
	run: Pick<RunEntry, "pid" | "detached">,
	connected: boolean,
): SidebarNotice {
	if (!connected) {
		return {
			tone: "disconnected",
			title: "Disconnected",
			lines: ["Instance ended", `was pid ${run.pid}`],
			action: { key: "t", label: "Start here" },
		};
	}

	return {
		tone: "connected",
		title: "Connected",
		lines: [
			"Already running in",
			run.detached ? "the background" : "another terminal",
			`pid ${run.pid}`,
		],
		action: { key: "t", label: "Restart here" },
	};
}

/**
 * Sidebar pane order for a connected viewer: active apps of the running
 * instance first (in config order, then any extra from the registry), then
 * startable apps the instance left out (`off`). No reactive tasks: the
 * registry keeps no state of them, so their panes could only guess.
 */
export function planAttachedPanes(input: {
	allApps: Readonly<Record<string, ResolvedApp>>;
	run: Pick<RunEntry, "apps">;
}): { panes: string[]; leftOut: Set<string> } {
	const inRun = new Set(input.run.apps.map((app) => app.name));
	const activeApps = Object.keys(input.allApps).filter((name) =>
		inRun.has(name),
	);
	for (const app of input.run.apps) {
		if (!activeApps.includes(app.name)) activeApps.push(app.name);
	}

	const leftOut = new Set(
		Object.entries(input.allApps)
			.filter(
				([name, config]) => config.devCommand !== false && !inRun.has(name),
			)
			.map(([name]) => name),
	);
	return { panes: [...activeApps, ...leftOut], leftOut };
}

function listLogFiles(dir: string): string[] {
	try {
		return readdirSync(dir)
			.filter((name) => name.endsWith(".log"))
			.sort();
	} catch {
		return [];
	}
}

export interface LogTailHandle {
	/** The running instance's log directory, once it exists on disk. */
	dir(): string | undefined;
	stop(): void;
}

/**
 * Replay recent lines of a run's `.buncargo/logs/<run>/*.log` files into
 * `output` in time order, then keep streaming what they append.
 */
export function startRunLogTail(
	root: string,
	sessionId: string,
	output: RunOutput,
): LogTailHandle {
	const offsets = new Map<string, number>();
	const findDir = () =>
		listRunLogDirs(root).findLast((dir) => isSessionLogDir(dir, sessionId));
	let logDir: string | undefined;
	let watcher: FSWatcher | undefined;

	const emit = (app: string, line: LogFileLine): void => {
		const parsed = Date.parse(line.time);
		const time = Number.isNaN(parsed) ? new Date() : new Date(parsed);
		if (line.text.startsWith(LOG_EVENT_PREFIX)) {
			const text = line.text.slice(LOG_EVENT_PREFIX.length);
			output.event(app, text, lineLevel(text), time);
		} else {
			output.line(app, line.text, { time });
		}
	};

	/** Every file's new lines, merged by time on the first read of a file. */
	const read = (): void => {
		if (!logDir) return;
		const fresh: Array<{ app: string; line: LogFileLine }> = [];
		for (const file of listLogFiles(logDir)) {
			const app = basename(file, ".log");
			const offset = offsets.get(app);
			try {
				const next = readLogLines(join(logDir, file), offset ?? 0, {
					tailBytes: offset === undefined ? INITIAL_LOG_BYTES : undefined,
				});
				offsets.set(app, next.offset);
				for (const line of next.lines) fresh.push({ app, line });
			} catch {
				// Rotated or removed between the listing and the read: next tick.
			}
		}
		fresh.sort((a, b) => a.line.time.localeCompare(b.line.time));
		for (const { app, line } of fresh) emit(app, line);
	};

	const watchDir = (dir: string): void => {
		watcher?.close();
		watcher = undefined;
		if (!existsSync(dir)) return;
		try {
			watcher = watch(dir, { persistent: false }, () => poll());
			watcher.on("error", () => {
				watcher?.close();
				watcher = undefined;
			});
		} catch {
			// The poll keeps reading when `fs.watch` cannot attach.
		}
	};

	const poll = (): void => {
		if (!logDir) {
			logDir = findDir();
			if (!logDir) return;
			watchDir(logDir);
		}
		read();
	};

	poll();
	if (!logDir) watchDir(logsRoot(root));
	const timer = setInterval(poll, LOG_POLL_MS);
	timer.unref?.();

	return {
		dir: () => logDir,
		stop: () => {
			clearInterval(timer);
			watcher?.close();
			watcher = undefined;
		},
	};
}

/** What `attachToExistingRun` needs of the checkout environment. */
export interface AttachEnvSource {
	root: string;
	projectName: string;
	portOffset: number;
	ports: Readonly<Record<string, number | undefined>>;
	urls: Readonly<Record<string, string | undefined>>;
	loopbackUrls: Readonly<Record<string, string | undefined>>;
	publicUrls: Readonly<Record<string, string | undefined>>;
	hosts: {
		active: boolean;
		mode: "loopback" | "tailscale";
		tld: string;
	} | null;
	apps: Readonly<Record<string, ResolvedApp>>;
}

function buildRunEndpointMaps(
	env: AttachEnvSource,
	run: RunEntry,
): {
	ports: Record<string, number | undefined>;
	urls: Record<string, string | undefined>;
	loopbackUrls: Record<string, string | undefined>;
	publicUrls: Record<string, string | undefined>;
} {
	const ports: Record<string, number | undefined> = { ...env.ports };
	const urls: Record<string, string | undefined> = { ...env.urls };
	const loopbackUrls: Record<string, string | undefined> = {
		...env.loopbackUrls,
	};
	const publicUrls: Record<string, string | undefined> = { ...env.publicUrls };

	for (const entry of [...run.services, ...run.apps]) {
		if (entry.port !== undefined) ports[entry.name] = entry.port;
		if (entry.url !== undefined) urls[entry.name] = entry.url;
		if (entry.loopbackUrl !== undefined) {
			loopbackUrls[entry.name] = entry.loopbackUrl;
		}
		if (entry.publicUrl !== undefined) publicUrls[entry.name] = entry.publicUrl;
	}

	return { ports, urls, loopbackUrls, publicUrls };
}

function openUrlForAttachedApp(
	env: AttachEnvSource,
	run: RunEntry,
	app: string,
): string | undefined {
	const row = run.apps.find((entry) => entry.name === app);
	return row?.openUrl ?? row?.url ?? environmentOpenUrl(env, app);
}

/**
 * Open the TUI connected to an already running buncargo instance in this
 * checkout. Streams its logs, mirrors its app statuses from `runs.json`,
 * forwards `r`/`s` to it, and lets the user press `t` (or click the sidebar
 * box) to stop its apps and run them in this terminal.
 */
export async function attachToExistingRun(input: {
	env: AttachEnvSource;
	run: RunEntry;
	serviceKeys: readonly string[];
	links: () => readonly LinkInspection[];
	egressGuard?: ResolvedEgressGuardConfig;
	/** What this run warned about before attaching, repeated in the Overview. */
	warnings?: readonly string[];
	/** Called once when the watched run ends, so this run can hold its containers. */
	onRunEnded?: () => Promise<void>;
	signal: AbortSignal;
	/** The terminal the viewer draws on; the process's own by default. */
	terminal?: { stdin: NodeJS.ReadStream; stdout: NodeJS.WriteStream };
}): Promise<AttachOutcome> {
	const { env, signal } = input;
	let latestRun = input.run;
	let connected = true;

	const { panes, leftOut } = planAttachedPanes({
		allApps: env.apps,
		run: latestRun,
	});
	const output = new RunOutput({
		terminals: "pipe",
		tailLines: ATTACHED_TAIL_LINES,
	});
	/** The run's rows and captured values, into what the TUI reads. */
	const mirror = (run: RunEntry) => {
		for (const app of run.apps) {
			output.state(app.name, attachedAppState(app), { quiet: true });
		}
		// Not `output.capture()`: the run reported them already.
		for (const [app, values] of capturedByApp(env.apps, run.captures ?? {})) {
			output.captured.set(app, values);
		}
	};
	mirror(latestRun);
	const urlFor = (app: string) => openUrlForAttachedApp(env, latestRun, app);

	// Ends every wait on the other run once there is no viewer, or no run, to
	// wait for: their timers would hold the process open after `q`.
	const watching = new AbortController();
	const sendRestart = async (name: string) => {
		if (!connected) {
			throw new Error(
				"The connected buncargo instance ended; press t to start services here",
			);
		}
		const { root } = env;
		const { sessionId } = latestRun;
		const row = latestRun.apps.find((app) => app.name === name);
		const id = requestRestart(root, sessionId, name);
		const taken = await awaitRestartTaken(
			root,
			sessionId,
			RESTART_TAKEN_MS,
			watching.signal,
		);
		if (!taken) {
			withdrawRestartRequest(root, sessionId, id);
			throw new Error(
				"The running instance takes no restart requests; press t to restart here",
			);
		}
		const answer = await awaitRestartReply(root, sessionId, id, {
			answerMs: RESTART_ANSWER_MS + (row?.stopGraceMs ?? DEFAULT_STOP_GRACE_MS),
			queuedUntil: Number.POSITIVE_INFINITY,
			runAlive: async () => connected,
			onQueued: () => {},
			signal: watching.signal,
		});
		if (!answer.reply) {
			throw new Error("The running instance did not answer in time");
		}
		return answer.reply;
	};

	output.controls = {
		restart: async (name) => {
			const reply = await sendRestart(name);
			return typedSwitch(reply, "status", {
				began: () => true,
				started: () => true,
				"not-ours": () => false,
				refused: ({ reason }) => {
					throw new Error(reason);
				},
				failed: ({ reason }) => {
					throw new Error(reason);
				},
			});
		},
		stop: async (name) => {
			if (!connected) throw new Error("The connected buncargo instance ended");
			const row = latestRun.apps.find((app) => app.name === name);
			if (!row) return false;
			// A reused row's server belongs to neither run: stopping it would
			// kill whatever holds the port.
			if (row.status === "reused" || row.pid === undefined) {
				throw new Error(
					`${name} is not the running instance's own process; nothing was stopped`,
				);
			}
			if (row.attached) {
				throw new Error(
					`stopping ${name} would end the other terminal's run; press t to restart here`,
				);
			}
			const sink = createStopSink(true);
			const code = await stopTarget(latestRun, name, false, sink);
			if (code === STOP_EXIT.ok) return true;
			const doc = sink.document(env.root, code);
			throw new Error(
				doc.refused[0]?.reason ??
					doc.failed[0]?.error ??
					`could not stop ${name}`,
			);
		},
	};

	output.startApp = async (name): Promise<StartReply> => {
		const reply = await sendRestart(name);
		return typedSwitch(reply, "status", {
			started: ({ apps }): StartReply => ({ status: "started", apps }),
			refused: ({ reason }): StartReply => ({ status: "refused", reason }),
			began: (): StartReply => ({ status: "started", apps: [name] }),
			failed: ({ reason }) => {
				throw new Error(reason);
			},
			"not-ours": ({ reason }) => {
				throw new Error(reason);
			},
		});
	};

	const settled = Promise.withResolvers<AttachOutcome>();
	let done = false;
	const finish = (outcome: AttachOutcome) => {
		if (done) return;
		done = true;
		settled.resolve(outcome);
	};
	const onAbort = () => finish("quit");
	signal.addEventListener("abort", onAbort, { once: true });
	if (signal.aborted) finish("quit");

	let tui: RunTui | undefined;
	let logTail: LogTailHandle | undefined;
	let runsWatch: ReturnType<typeof watchCheckoutRuns> | undefined;
	let watchLoop: Promise<void> | undefined;
	try {
		const { RunTui: RunTuiClass } = await import("./tui/run-tui");
		const view: RunTui = new RunTuiClass({
			output,
			apps: panes,
			leftOut,
			profile: latestRun.profile,
			urlFor,
			actions: appActions(env.apps),
			logPath: (app) => {
				const dir = logTail?.dir();
				if (!dir) return undefined;
				return app ? join(dir, `${app}.log`) : dir;
			},
			sidebarNotice: () => attachedRunNotice(latestRun, connected),
			onNoticeAction: () => finish("takeover"),
			quit: () => finish("quit"),
			...input.terminal,
			info: () => {
				const endpoints = buildRunEndpointMaps(env, latestRun);
				const banner = connected
					? ` ${pc.cyan("●")} Connected to running buncargo instance (${runLabel(latestRun)}) · ${pc.bold("t")} restart here`
					: ` ${pc.yellow("○")} Connected buncargo instance (pid ${latestRun.pid}) ended · ${pc.bold("t")} start here`;
				return [
					banner,
					"",
					...formatTuiInfoLines({
						projectName: latestRun.projectName,
						root: env.root,
						portOffset: env.portOffset,
						profile: latestRun.profile,
						hostsMode: hostsModeLabel(env.hosts),
						egressGuard: input.egressGuard,
						...endpoints,
						serviceKeys:
							latestRun.services.length > 0
								? latestRun.services.map((service) => service.name)
								: input.serviceKeys,
						appNames: [
							...new Set([
								...latestRun.apps.map((app) => app.name),
								...leftOut,
							]),
						],
						reusedNames: new Set(
							latestRun.apps
								.filter((app) => app.status === "reused")
								.map((app) => app.name),
						),
						leftOutNames: leftOut,
						taskNames: [],
						urlFor,
						output,
						links: input.links(),
					}),
				];
			},
		});
		tui = view;
		if (done) return await settled.promise;

		// The Overview hears only what is said after `start()`: the history
		// replays into it from here.
		view.start();
		logTail = startRunLogTail(env.root, latestRun.sessionId, output);
		output.event(
			"buncargo",
			`Connected to running buncargo instance (${runLabel(latestRun)}). Press t to restart services in this terminal.`,
		);
		for (const warning of input.warnings ?? []) {
			output.event("buncargo", warning, "warn");
		}

		const registry = watchCheckoutRuns(env.root, {
			fallbackMs: REGISTRY_FALLBACK_MS,
		});
		runsWatch = registry;
		watchLoop = (async () => {
			while (!done) {
				await registry.next();
				if (done) return;
				const liveRuns = await registry
					.read()
					.catch((): RunEntry[] | undefined => undefined);
				if (!liveRuns || done) continue;

				const current = liveRuns.find(
					(entry) => entry.sessionId === latestRun.sessionId,
				);
				if (current) {
					latestRun = current;
					mirror(current);
					view.refresh();
					continue;
				}
				if (!connected) continue;

				connected = false;
				watching.abort();
				for (const app of latestRun.apps) {
					output.state(
						app.name,
						{ state: "stopped", detail: "ended", restartable: false },
						{ quiet: true },
					);
				}
				output.event(
					"buncargo",
					`Connected buncargo instance (pid ${latestRun.pid}) ended. Press t to start services here, or q to quit.`,
					"warn",
				);
				view.refresh();
				await input.onRunEnded?.().catch((error: unknown) => {
					output.event(
						"buncargo",
						`Could not claim this checkout's containers: ${getErrorMessage(error)}`,
						"error",
					);
				});
			}
		})();

		return await settled.promise;
	} finally {
		done = true;
		// A restart still waiting on the other run gives up with the viewer.
		connected = false;
		watching.abort();
		signal.removeEventListener("abort", onAbort);
		runsWatch?.close();
		logTail?.stop();
		await watchLoop?.catch(() => {});
		try {
			await output.close();
		} finally {
			tui?.stop();
			output.dispose();
		}
	}
}
