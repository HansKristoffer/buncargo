import { resolve } from "node:path";
import { anySignal, getErrorMessage, startTimer } from "hanzio";
import type { ResolvedApp, TaskConfig } from "../../types";
import { childProcessEnv } from "../child-env";
import { pc } from "../colors";
import { type BackgroundTask, startBackgroundTask } from "../scope";
import { formatDone, formatStep } from "../style";
import type { AppLife } from "./app-lifecycle";
import { commandExit, spawnAppCommand } from "./app-process";
import type { AppScreen } from "./app-screen";
import { watchApp } from "./app-watch";
import type { AppState, RunOutput } from "./run-output";

/**
 * Reactive finite one-shot tasks during `buncargo dev` / `env.start()`.
 *
 * Unlike supervised servers/workers, a reactive task runs to completion and
 * exits 0 (e.g. OpenAPI client codegen against a live backend). Each task is
 * single-flight with at most one coalesced follow-up run, reports failures
 * without killing the dev session, and responds to `onAppReady` (initial boot
 * plus restarts), `watch` file edits (disabled by `--no-watch`), or manual
 * triggers (`r` in the TUI, `buncargo run <name>`).
 */

/**
 * Reactive tasks active for a run whose startable/reused apps are
 * `selectedApps` and whose selected services are `selectedServices`.
 */
export function selectReactiveTasks(
	tasks: Readonly<Record<string, TaskConfig>> | undefined,
	selectedApps: ReadonlySet<string>,
	selectedServices: ReadonlySet<string>,
): Record<string, TaskConfig> {
	const isActive = (task: TaskConfig) => {
		const { app, onAppReady = [], requiredServices = [] } = task;
		const isReactive = onAppReady.length > 0 || task.watch !== undefined;
		const apps = app === undefined ? onAppReady : [app, ...onAppReady];
		const canRun =
			apps.every((name) => selectedApps.has(name)) &&
			requiredServices.every((name) => selectedServices.has(name));
		return isReactive && canRun;
	};
	return Object.fromEntries(
		Object.entries(tasks ?? {}).filter(([, task]) => isActive(task)),
	);
}

/** Reactive one-shot tasks (`onAppReady` / `watch`) a session supervises beside its apps. */
export interface ReactiveTasksInput {
	tasks: Readonly<Record<string, TaskConfig>>;
	/** Full configured apps map so `task.app` resolves its default `cwd` even when reused. */
	apps: Readonly<Record<string, Pick<ResolvedApp, "cwd">>>;
	/** Fresh environment for one run of `task` (active profile, live URLs, secrets). */
	buildEnv: (
		task: TaskConfig,
		signal: AbortSignal,
	) => Record<string, string> | Promise<Record<string, string>>;
	/** Apps already running and healthy before this session spawned (e.g. reused apps). */
	initialReadyApps?: readonly string[];
}

interface ReactiveSession {
	root: string;
	output: RunOutput;
	signal: AbortSignal;
	/** Whether to arm `task.watch` file watchers (`--no-watch` passes `false`). */
	watch?: boolean;
	unsetEnv?: readonly string[];
}

/** A runner for `input`'s tasks, or undefined when it has none. */
export function createReactiveTasks(
	input: ReactiveTasksInput | false | undefined,
	session: ReactiveSession,
): ReactiveTaskRunner | undefined {
	if (!input || Object.keys(input.tasks).length === 0) return undefined;
	return new ReactiveTaskRunner({ ...session, ...input });
}

interface TaskRuntime {
	readonly name: string;
	readonly task: TaskConfig;
	readonly cwd: string;
	/** Its runs, until no trigger is waiting. Undefined while idle. */
	active?: BackgroundTask;
	/** Why it runs next: the latest trigger no run has taken up yet. */
	pendingReason?: string;
	/** Prevents `arm()` from double-triggering tasks already fired by wave readiness. */
	triggeredInitialReady: boolean;
}

/** `message` says what kept the command from running to an exit. */
type TaskOutcome =
	{ ok: true } | { ok: false; detail: string; message?: string };

/** Runs one dev session's reactive tasks, as described at the top of this module. */
export class ReactiveTaskRunner {
	private readonly entries = new Map<string, TaskRuntime>();
	private readonly readyApps: Set<string>;
	private readonly stopController = new AbortController();
	private readonly signal: AbortSignal;

	constructor(private readonly options: ReactiveTasksInput & ReactiveSession) {
		this.readyApps = new Set(options.initialReadyApps);
		this.signal = anySignal(options.signal, this.stopController.signal);

		for (const [name, task] of Object.entries(options.tasks)) {
			const appCwd = task.app ? options.apps[task.app]?.cwd : undefined;
			const cwd = resolve(options.root, task.cwd ?? appCwd ?? ".");
			this.entries.set(name, { name, task, cwd, triggeredInitialReady: false });

			// `restartable: false` keeps stream mode from printing a failure banner
			// for the initial idle state before the task has ever run.
			this.setState(name, "stopped", "idle", false);
		}
	}

	has(name: string): boolean {
		return this.entries.has(name);
	}

	/** Observe an app's supervision lifecycle step; triggers `onAppReady` tasks when ready. */
	onAppPhase(
		appName: string,
		phase: AppLife["phase"],
		previous: AppLife["phase"],
	): void {
		if (this.signal.aborted) return;

		if (phase !== "ready") {
			this.readyApps.delete(appName);
			return;
		}

		this.readyApps.add(appName);
		if (previous === "ready") return;

		for (const entry of this.entries.values()) {
			const waiting = entry.task.onAppReady ?? [];
			if (!waiting.includes(appName) || !this.areReady(waiting)) continue;
			entry.triggeredInitialReady = true;
			this.trigger(entry.name, `${appName} ready`);
		}
	}

	private areReady(apps: readonly string[]): boolean {
		return apps.every((name) => this.readyApps.has(name));
	}

	/**
	 * Arm file watchers (unless `--no-watch`) and trigger any `onAppReady` task
	 * whose prerequisite apps were already healthy via reuse. Called once.
	 */
	arm(): void {
		if (this.signal.aborted) return;

		for (const entry of this.entries.values()) {
			const { name, cwd, task } = entry;
			const waiting = task.onAppReady ?? [];
			const missedReady = waiting.length > 0 && !entry.triggeredInitialReady;
			if (missedReady && this.areReady(waiting)) {
				this.trigger(name, `${waiting.join(", ")} ready`);
			}

			if (this.options.watch !== false && task.watch) {
				watchApp({
					name,
					dir: cwd,
					config: task.watch,
					signal: this.signal,
					onChange: (reason) => this.trigger(name, reason),
				});
			}
		}
	}

	/**
	 * Trigger one task. If it is already running, coalesce at most one
	 * follow-up run with the latest reason. Returns `true` when accepted.
	 */
	trigger(name: string, reason: string): boolean {
		const entry = this.entries.get(name);
		if (!entry || this.signal.aborted) return false;

		entry.pendingReason = reason;
		entry.active ??= startBackgroundTask(
			(signal) => this.runPending(entry, signal),
			{ parent: this.signal },
		);
		return true;
	}

	/**
	 * Cancel one running task (and drop any queued follow-up run) without
	 * stopping the rest of the session. Returns `true` when an active run was
	 * cancelled.
	 */
	async cancel(name: string): Promise<boolean> {
		const active = this.entries.get(name)?.active;
		if (!active) return false;

		await active.interrupt();
		return true;
	}

	/** Stop watchers, cancel pending env/spawns, terminate active children, and await settlement. */
	async stop(): Promise<void> {
		this.stopController.abort();
		await Promise.all(
			[...this.entries.values()].map((entry) => entry.active?.settled()),
		);
	}

	private setState(
		name: string,
		state: AppState,
		detail: string,
		restartable = true,
	): void {
		this.options.output.state(name, {
			state,
			detail,
			restartable,
			rerunCommand: `buncargo run ${name}`,
		});
	}

	private async runPending(
		entry: TaskRuntime,
		signal: AbortSignal,
	): Promise<void> {
		try {
			while (entry.pendingReason !== undefined && !signal.aborted) {
				const reason = entry.pendingReason;
				entry.pendingReason = undefined;
				await this.runOnce(entry, reason, signal);
			}
		} finally {
			// As the loop ends: a trigger from here on starts a run of its own.
			entry.pendingReason = undefined;
			entry.active = undefined;
		}
	}

	/** One run and what its row, screen and log say of it. */
	private async runOnce(
		entry: TaskRuntime,
		reason: string,
		signal: AbortSignal,
	): Promise<void> {
		const { name } = entry;
		const { output } = this.options;
		// AppScreen feeds committed rows to Overview and `<task>.log`; stream
		// mode has no screen and uses `announce` instead to avoid duplicates.
		const screen = output.terminals === "pty" ? output.screen(name) : undefined;
		const show = async (line: string) => {
			screen?.write(`${line}\r\n`);
			await screen?.flush();
		};
		const elapsed = startTimer();

		this.setState(name, "starting", "running");
		if (screen) screen.write(pc.dim(`── running ${name} (${reason}) ──\r\n`));
		else {
			const raw = formatStep(`⚙️  Running ${name} (${reason})`);
			output.announce(name, `running (${reason})`, { raw });
		}

		const outcome = await this.runCommand(entry, signal, screen);
		await screen?.flush();
		const took = `${Math.round(elapsed())}ms`;

		// The run is ending: its rows stay as they were.
		if (this.signal.aborted) return;

		if (signal.aborted) {
			await show(pc.dim(`── stopped ${name} ──`));
			this.setState(name, "stopped", "stopped");
			return;
		}

		if (outcome.ok) {
			this.setState(name, "ready", "ok");
			const finished = `finished (${took})`;
			if (screen) await show(pc.green(`✓ ${name} ${finished}`));
			else {
				const raw = formatDone(`${name} ${finished}`);
				output.announce(name, finished, { raw });
			}
			return;
		}

		const { detail, message } = outcome;
		await show(pc.red(message ?? `✗ ${name} failed (${detail}, ${took})`));
		if (message !== undefined && !screen) output.event(name, message, "error");
		this.setState(name, "failed", detail);
	}

	private async runCommand(
		{ name, task, cwd }: TaskRuntime,
		signal: AbortSignal,
		screen: AppScreen | undefined,
	): Promise<TaskOutcome> {
		const { buildEnv, output, unsetEnv } = this.options;
		let detail = "env error";
		try {
			const envVars = await buildEnv(task, signal);
			signal.throwIfAborted();

			detail = "spawn error";
			const child = spawnAppCommand(task.command, {
				cwd,
				env: childProcessEnv({ ...process.env, ...envVars }, unsetEnv),
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
			});
			// A pipe's lines end in a bare LF, which alone leaves a terminal's
			// cursor in the column it was in.
			if (screen) screen.term.options.convertEol = true;
			for (const stream of [child.stdout, child.stderr]) {
				if (!screen) output.pipe(name, stream);
				else
					stream?.setEncoding("utf8").on("data", (text: string) => {
						screen.write(text);
					});
			}

			detail = "error";
			const { code, signal: killedBy } = await commandExit(
				child,
				"close",
				signal,
			);
			if (code === 0) return { ok: true };
			return {
				ok: false,
				detail: killedBy ? `signal ${killedBy}` : `exit ${code ?? 1}`,
			};
		} catch (error) {
			return { ok: false, detail, message: getErrorMessage(error) };
		}
	}
}
