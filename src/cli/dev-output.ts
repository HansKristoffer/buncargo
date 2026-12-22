import { getErrorMessage } from "hanzio";
import { environmentOpenUrl, type OpenUrlSource } from "../core/app-url";
import { pc } from "../core/colors";
import { AppLogs } from "../core/process/app-logs";
import { printStream, RunOutput } from "../core/process/run-output";
import { isInteractive } from "../core/prompt";
import { colorizeName, prefixWidth } from "../core/style";
import type {
	LinkInspection,
	ResolvedApp,
	ResolvedEgressGuardConfig,
} from "../types";
import { startWhenBound } from "./dev-late-start";
import * as log from "./log";
import {
	type RestartReply,
	watchRestartRequests,
	watchSendRequests,
} from "./restart-requests";
import type { RunTui, TuiAction } from "./tui/run-tui";

/** What `runDevFlow` needs of the environment to show a run's output. */
interface DevOutputSource extends OpenUrlSource {
	root: string;
	sessionId: string;
}

/**
 * Where a dev run's app output goes. The TUI when there is a terminal to draw
 * it in and `--no-tui` was not passed; stream mode (prefixed lines) otherwise. Never both:
 * two writers on one screen is the garbling the TUI exists to end. Both write
 * the log files and answer `buncargo restart`.
 */
export async function openDevOutput(
	env: DevOutputSource,
	apps: Record<string, ResolvedApp>,
	options: {
		tui: "auto" | "on" | "off";
		tasks?: readonly string[];
		/** Apps the run left out, which the TUI lists to start and `restart` starts. */
		leftOut?: readonly string[];
		/** Full configured apps map so late-started apps still receive declared `actions`. */
		allApps?: Readonly<Record<string, ResolvedApp>>;
		profile?: string;
		info?: (output: RunOutput) => readonly string[];
		/**
		 * The seed's command, and whether the restart of an app that just
		 * began reruns it (`SeedRuns.rerunsAfterRestart`).
		 */
		reseed?: { command: string; reruns(app: string): boolean };
	},
) {
	let logs: AppLogs | undefined;
	try {
		logs = new AppLogs(env.root, env.sessionId);
	} catch (error) {
		log.warn(`App output is not logged to files: ${String(error)}`);
	}

	const taskNames = options.tasks ?? [];
	const leftOut = new Set(options.leftOut);
	// Keep left-out apps alongside active apps, above the `Tasks` divider.
	const panes = [...Object.keys(apps), ...leftOut, ...taskNames];
	const terminal = isInteractive();
	if (options.tui === "on" && !terminal) {
		log.warn("--tui needs a terminal; printing prefixed lines instead.");
	}

	const actions = appActions(options.allApps ?? apps);
	const useTui = options.tui !== "off" && terminal && panes.length > 0;

	// In the TUI every app gets a terminal of its own, sized to its pane.
	// Load the TUI modules only when a terminal actually draws it, so detached,
	// CI and stream runs skip parsing them.
	const output = new RunOutput({ terminals: useTui ? "pty" : "pipe", logs });
	let tui: RunTui | undefined;
	if (useTui) {
		const { RunTui: RunTuiClass } = await import("./tui/run-tui");
		tui = new RunTuiClass({
			output,
			apps: panes,
			taskNames: new Set(taskNames),
			leftOut,
			profile: options.profile,
			info: () => options.info?.(output) ?? [],
			urlFor: (app) => environmentOpenUrl(env, app),
			actions,
			logPath: (app) => (app ? logs?.file(app) : logs?.dir),
			quit: () => process.kill(process.pid, "SIGINT"),
			stdin: process.stdin,
			stdout: process.stdout,
		});
	}

	// Once a late-started app leaves its initial `starting` phase (ready/stopped/failed),
	// graduate it out of `pendingLeftOut` so later `buncargo restart` calls restart it normally.
	const pendingLeftOut = new Set(options.leftOut);
	output.subscribe({
		state: (app, detail) => {
			if (detail.state !== "starting") pendingLeftOut.delete(app);
		},
	});

	if (!tui) {
		printStream(output, { width: prefixWidth(panes) });
		// Stream mode has no footer: say once where each declared action leads.
		const hinted = new Set<TuiAction>();
		output.subscribe({
			capture: (app, captured) => {
				for (const action of actions) {
					const isThisCapture =
						action.app === app && action.open === captured.name;
					if (!isThisCapture || hinted.has(action)) continue;

					hinted.add(action);
					log.hint(
						`${app}: ${action.label} → buncargo open ${app} ${action.open}`,
					);
				}
			},
		});
	}

	// Left waiting until the spawner binds `controls`, rather than read and
	// dropped by a run still starting.
	const reseed = options.reseed;
	const stopRestarts = watchRestartRequests(
		env.root,
		env.sessionId,
		(app, queued) =>
			restartReply(
				output,
				app,
				{
					leftOut: pendingLeftOut,
					reseed: (name) => (reseed?.reruns(name) ? reseed.command : undefined),
				},
				queued,
			),
		() => output.controls !== undefined,
	);

	// Keys for an app under a pseudo-terminal: one in the TUI, or an
	// interactive app with no terminal to attach to.
	const stopSends = watchSendRequests(env.root, env.sessionId, (app, text) => {
		const refusal = sendRefusal(output, app);
		if (refusal !== undefined) {
			output.event(app, `buncargo send: ${refusal}`, "warn");
			return refusal;
		}

		output.screens.get(app)?.input(text);
		return undefined;
	});

	return {
		output,
		start: () => tui?.start(),
		stop: async () => {
			// Before either view goes: what the apps left on screen reaches it,
			// as it does the log files. Dispose virtual terminals (and every
			// listener above) after the TUI releases its markers, even if
			// `close()` rejects.
			try {
				await output.close();
			} finally {
				tui?.stop();
				output.dispose();
				stopRestarts();
				stopSends();
			}
		},
	};
}

/**
 * What came of `buncargo restart <app>`, for the command waiting on it. An
 * app the run left out (`run.leftOut`) is started instead; asked while the
 * run is still starting (its seed, a later wave), it waits for that, says
 * so through `queued`, and starts it then. `run.reseed` is the seed command
 * a restart of the app reruns, if any, asked once the restart replaced its
 * process: whether it stopped a running seed is known by then.
 */
export async function restartReply(
	output: Pick<
		RunOutput,
		"controls" | "states" | "startApp" | "whenStartAppBound"
	>,
	app: string,
	run: {
		leftOut: ReadonlySet<string>;
		reseed: (app: string) => string | undefined;
	},
	queued: () => void,
): Promise<RestartReply> {
	const { leftOut } = run;
	// Taken on and not up yet: asking again is not a restart of it.
	if (leftOut.has(app) && output.states.get(app)?.state === "starting") {
		return { status: "started", apps: [] };
	}

	if (!output.states.has(app) && leftOut.has(app)) {
		try {
			return (
				(await startWhenBound(output, app, queued)) ?? {
					status: "failed",
					reason:
						"the run ended before its startup finished; nothing was started",
				}
			);
		} catch (error) {
			return { status: "failed", reason: getErrorMessage(error) };
		}
	}

	if (!output.states.has(app) || !output.controls) {
		return { status: "not-ours", reason: `this run started no app "${app}"` };
	}

	try {
		if (!(await output.controls.restart(app))) {
			return {
				status: "not-ours",
				reason:
					"its process is not this run's (reused from another terminal), or the run is ending",
			};
		}
		const reseed = run.reseed(app);
		return { status: "began", ...(reseed ? { reseed } : {}) };
	} catch (error) {
		return { status: "failed", reason: getErrorMessage(error) };
	}
}

/** Why `app` cannot take keys from `buncargo send`, or `undefined` when it can. */
export function sendRefusal(
	output: Pick<RunOutput, "screens" | "states">,
	app: string,
): string | undefined {
	if (!output.screens.has(app)) {
		return "it has no terminal of its own to type into; every app in the TUI has one, and outside it an app with interactive: true";
	}

	const state = output.states.get(app)?.state;
	if (state === "stopped" || state === "failed")
		return `it is not running (${state}); start it again with \`buncargo restart ${app}\``;
	return undefined;
}

export function appActions(
	apps: Readonly<Record<string, ResolvedApp>>,
): TuiAction[] {
	return Object.entries(apps).flatMap(([app, config]) =>
		(config.actions ?? []).map((action) => ({ app, ...action })),
	);
}

/** How the info overlay names the run's hosts, or `undefined` without named hosts. */
export function hostsModeLabel(
	hosts: {
		readonly active: boolean;
		readonly mode: "loopback" | "tailscale";
		readonly tld: string;
	} | null,
): string | undefined {
	if (!hosts?.active) return undefined;
	return hosts.mode === "tailscale" ? "tailscale" : `https://*.${hosts.tld}`;
}

/** Live environment summary shown inside the TUI's `i` / `?` overlay. */
export function formatTuiInfoLines(input: {
	projectName: string;
	root: string;
	portOffset: number;
	profile?: string;
	hostsMode?: string;
	egressGuard?: ResolvedEgressGuardConfig;
	ports: Readonly<Record<string, number | undefined>>;
	urls: Readonly<Record<string, string | undefined>>;
	loopbackUrls: Readonly<Record<string, string | undefined>>;
	publicUrls: Readonly<Record<string, string | undefined>>;
	serviceKeys: readonly string[];
	appNames: readonly string[];
	reusedNames: ReadonlySet<string>;
	leftOutNames: ReadonlySet<string>;
	taskNames: readonly string[];
	urlFor: (app: string) => string | undefined;
	output: RunOutput;
	links: readonly LinkInspection[];
}): string[] {
	const lines: string[] = [];
	const meta = [
		pc.bold(input.projectName),
		input.profile ? `profile: ${pc.cyan(input.profile)}` : undefined,
		`offset: +${input.portOffset}`,
		input.hostsMode ? `hosts: ${input.hostsMode}` : undefined,
		input.egressGuard?.enabled
			? `egress: ${input.egressGuard.mode}`
			: undefined,
	].filter((part): part is string => part !== undefined);

	lines.push(` ${meta.join(pc.dim(" · "))}`);
	lines.push(` ${pc.dim(input.root)}`);

	/** A titled list of `rows`, their names padded to one width; nothing without rows. */
	const section = <T extends { name: string }>(
		title: string,
		rows: readonly T[],
		render: (label: string, row: T) => string,
	) => {
		if (rows.length === 0) return;
		const width = Math.max(8, ...rows.map((row) => row.name.length));
		lines.push("", pc.bold(` ${title}`));
		for (const row of rows) {
			lines.push(`  ${render(row.name.padEnd(width), row)}`);
		}
	};
	const named = (names: readonly string[]) => names.map((name) => ({ name }));

	section("Services", named(input.serviceKeys), (label, { name }) => {
		const port = input.ports[name];
		const detail = input.urls[name] ?? (port !== undefined ? `:${port}` : "");
		return `${pc.green("●")} ${label}  ${pc.dim(detail)}`;
	});

	section("Apps", named(input.appNames), (label, { name }) => {
		const state = input.output.states.get(name);
		if (input.leftOutNames.has(name) && !state) {
			return `${pc.dim(label)}  ${pc.dim("not started")}  ${pc.dim("[off]")}`;
		}
		const status = input.reusedNames.has(name)
			? pc.cyan("reused")
			: (state?.detail ?? state?.state ?? "starting");
		const open = input.urlFor(name);
		const loopback = input.loopbackUrls[name];
		const address = open ? pc.cyan(open) : pc.dim("worker");
		const extra =
			open && loopback && open !== loopback ? pc.dim(` (${loopback})`) : "";
		return `${colorizeName(label)}  ${address}${extra}  ${pc.dim(`[${status}]`)}`;
	});

	section("Reactive Tasks", named(input.taskNames), (label, { name }) => {
		const state = input.output.states.get(name);
		const status = state?.detail ?? state?.state ?? "idle";
		return `${colorizeName(label)}  ${pc.dim(status)}`;
	});

	const tunnels = Object.entries(input.publicUrls).flatMap(([name, url]) =>
		url === undefined ? [] : [{ name, url }],
	);
	section(
		"Public Tunnels",
		tunnels,
		(label, { url }) => `${colorizeName(label)}  ${pc.cyan(url)}`,
	);

	section("Links", input.links, (label, { status, link }) => {
		const row = `${label}  ${pc.dim(status)}`;
		if (!link) return row;
		const branch = link.branch ? ` (${link.branch})` : "";
		return `${row}  ${link.projectName}${branch} ${pc.dim(link.root)}`;
	});

	return lines;
}
