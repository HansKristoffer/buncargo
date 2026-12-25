import { getErrorMessage, pMap } from "hanzio";
import {
	readAllOffsetClaims,
	releaseSuffixedClaimsOf,
} from "../../core/offset-claims";
import { appPorts, findMonorepoRoot } from "../../core/ports";
import { waitForPortsReleased } from "../../core/process/port-probe";
import {
	DEFAULT_STOP_GRACE_MS,
	PORT_RELEASE_WAIT_MS,
	ProcessIdentityUnreadable,
	runStopGraceMs,
	terminateProcessGroup,
} from "../../core/process/terminate";
import { confirm, isInteractive } from "../../core/prompt";
import {
	describeRunStop,
	readRunStops,
	recentRunStops,
	recordEvents,
	removalActor,
	removalOwner,
} from "../../core/removal-log";
import {
	findCheckoutRuns,
	findRunsByRoot,
	heldOnlyOn,
	patchRun,
	type RunAppEntry,
	type RunEntry,
	type RunServiceEntry,
	recordedContainerRuntimes,
	retireRuns,
} from "../../core/run-registry";
import { cliName } from "../../core/runtime-flags";
// Not through `environment/index`: `stop` loads no config, and BuncargoBar's
// buttons run it.
import { runsKeepingServices } from "../../environment/run-keep";
import { defineCommand, type Parsed } from "../command-spec";
import { argumentsError } from "../errors";
import type { StopJson } from "../json-documents";
import * as log from "../log";

/**
 * 0 stopped, or nothing was running · 1 it could not be stopped (a teardown
 * failed, the runtime did not answer), or bad arguments · 2 a named app or
 * service matched nothing · 3 refused: left running on purpose, needing a
 * confirmation or `--force`, or because what it would signal could not be
 * identified. BuncargoBar always passes `--force` and shows a 3's reason.
 */
export const STOP_EXIT = { ok: 0, failed: 1, notFound: 2, refused: 3 } as const;

const STOP_SPEC = {
	name: "stop",
	summary: "Stop one app or service, or a whole run",
	flags: {
		root: {
			kind: "string",
			value: "<path>",
			description: "Checkout whose run to act on (default: this one)",
		},
		run: {
			kind: "string",
			value: "<session>",
			description:
				"One run session from buncargo runs (default: matching checkout sessions)",
		},
		all: {
			kind: "boolean",
			description:
				"Stop the whole run: dev servers and containers, and an ended run's idle containers",
		},
		force: {
			kind: "boolean",
			description: "Skip the confirmation for a risky target",
		},
		json: {
			kind: "boolean",
			description: "One JSON document on stdout",
		},
	},
	args: [
		{
			name: "<name>",
			description: "App or service from `buncargo runs`",
			variadic: true,
		},
	],
	examples: [
		{
			command: "bunx buncargo stop",
			description:
				"Same as --all: stop this checkout's run (one in another terminal asks first)",
		},
		{ command: "bunx buncargo stop api", description: "Stop one dev server" },
		{
			command: "bunx buncargo stop postgres",
			description: "Stop one service's container",
		},
		{
			command: "bunx buncargo stop --all",
			description: "Stop this checkout's whole run",
		},
	],
} as const;

/**
 * `buncargo stop`: stop one app, one service, or a whole run.
 *
 * The menu bar app's kill buttons are this command; it never signals processes
 * or talks to Docker itself. Everything comes from the run registry, so this
 * loads no config and is safe to run from anywhere.
 *
 * Stopping one dev server does not end the run. A signalled exit reaches the
 * child supervisor with a null exit code, which is the one case it does not
 * treat as failure, so the other apps and the containers keep going.
 */
export const stopCommand = defineCommand({
	spec: STOP_SPEC,
	exits: {
		[STOP_EXIT.ok]: "stopped, or nothing was running",
		[STOP_EXIT.failed]:
			"could not stop it (a teardown failed, the runtime did not answer), or bad arguments",
		[STOP_EXIT.notFound]: "a named app or service matched nothing",
		[STOP_EXIT.refused]:
			"refused: left running (needs a confirmation or --force, or its process could not be identified)",
	},
	json: "StopJson (--json)",
	run: (parsed) => stop(parsed),
});

/**
 * What `stop` did to each target: said as it happens, or collected for one
 * {@link StopJson}. Each outcome returns its exit code.
 */
export function createStopSink(json: boolean) {
	const stopped: string[] = [];
	const alreadyStopped: string[] = [];
	const refused: StopJson["refused"] = [];
	const notFound: string[] = [];
	const failed: StopJson["failed"] = [];
	const warnings: string[] = [];

	const say = (
		print: (message: string) => void,
		message: string,
		hints: readonly string[] = [],
	) => {
		if (json) return;
		print(message);
		for (const hint of hints) log.hint(hint);
	};

	return {
		interactive: !json && isInteractive(),
		info: (message: string) => say(log.info, message),
		stopped(target: string, message: string) {
			stopped.push(target);
			say(log.done, message);
			return STOP_EXIT.ok;
		},
		stoppedWithWarning(target: string, warning: string, hint: string) {
			stopped.push(target);
			warnings.push(warning);
			say(log.warn, warning, [hint]);
			return STOP_EXIT.ok;
		},
		alreadyStopped(target: string, message: string) {
			alreadyStopped.push(target);
			say(log.info, message);
			return STOP_EXIT.ok;
		},
		refused(target: string, reason: string, hints?: readonly string[]) {
			refused.push({ target, reason });
			say(log.error, reason, hints);
			return STOP_EXIT.refused;
		},
		notFound(target: string, message: string, hints?: readonly string[]) {
			notFound.push(target);
			say(log.error, message, hints);
			return STOP_EXIT.notFound;
		},
		failed(target: string, error: string, hints?: readonly string[]) {
			failed.push({ target, error });
			say(log.error, error, hints);
			return STOP_EXIT.failed;
		},
		document: (root: string, exitCode: number): StopJson => ({
			version: 1,
			exitCode,
			root,
			stopped,
			alreadyStopped,
			refused,
			notFound,
			failed,
			warnings,
		}),
	};
}

type StopSink = ReturnType<typeof createStopSink>;

/** How many projects, or named targets, stop at once. */
const STOP_CONCURRENCY = 6;

/** The exit code of several stops: the last one that did not succeed. */
function lastFailure(codes: readonly number[]): number {
	return codes.findLast((code) => code !== STOP_EXIT.ok) ?? STOP_EXIT.ok;
}

async function stop({
	values,
	positionals: names,
}: Parsed<typeof STOP_SPEC>): Promise<number> {
	if (names.length > 0 && values.all) {
		throw argumentsError(
			["--all stops everything; do not also name targets."],
			"stop",
		);
	}

	const { force, json } = values;
	const root = values.root ?? findMonorepoRoot();
	const sink = createStopSink(json);
	const finish = (exitCode: number): number => {
		if (json) log.line(JSON.stringify(sink.document(root, exitCode), null, 2));
		return exitCode;
	};
	const selected = (run: RunEntry) =>
		!values.run || run.sessionId === values.run;
	const checkout = await findCheckoutRuns(root);
	const runs = checkout.live.filter(selected);

	// A finished run's apps are gone, so only its services are targets.
	const held = checkout.held
		.filter(selected)
		.map((run) => ({ ...run, apps: [] }));
	// With no live run, the watchdog may have stopped it: say so either way.
	const stoppedByWatchdog =
		runs.length === 0
			? recentRunStops(readRunStops(), held, Date.now()).find(
					(record) => record.root === root,
				)
			: undefined;

	// Agents and project docs say `buncargo stop` meaning "stop my run":
	// that is what a bare stop does. A run in another terminal still asks
	// (or, without a terminal, refuses and names --force), as --all does.
	const all = names.length === 0;

	if (runs.length === 0 && held.length === 0) {
		// Stopping a run that is not there leaves nothing to do; a named target
		// that matches nothing is a mistake worth an exit code.
		if (all) {
			sink.info(`Nothing running for this checkout (${root}).`);
			if (stoppedByWatchdog) sink.info(describeRunStop(stoppedByWatchdog));
			return finish(STOP_EXIT.ok);
		}
		const message = `No active buncargo run for ${root}.`;
		if (json) {
			for (const name of names) sink.notFound(name, message);
			return finish(STOP_EXIT.notFound);
		}
		const bin = cliName();
		log.error(message);
		if (stoppedByWatchdog) {
			log.hint(describeRunStop(stoppedByWatchdog));
			log.hint(`Start it again with \`${bin} dev --detach\`.`);
		} else log.hint(`Run \`${bin} runs\` to see what is active.`);
		return STOP_EXIT.notFound;
	}

	if (stoppedByWatchdog) sink.info(describeRunStop(stoppedByWatchdog));

	if (all) {
		// Sessions of one project stop one by one, or they would race through
		// `tearDown`. Distinct projects stop at once, unless one may ask first.
		const stopSessions = async (sessions: readonly RunEntry[]) =>
			lastFailure(
				await pMap(sessions, (run) => stopWholeRun(run, force, sink), {
					concurrency: 1,
				}),
			);
		const result = lastFailure(
			await pMap(
				Map.groupBy(runs, (run) => run.projectName).values(),
				stopSessions,
				{ concurrency: force || !sink.interactive ? STOP_CONCURRENCY : 1 },
			),
		);
		// A run left standing was declined or could not be stopped: its
		// checkout's other leftovers are not this command's to judge then.
		if (result !== STOP_EXIT.ok) return finish(result);
		// Read again: a stopped run has retired its own entry, or released it
		// when another run keeps its containers.
		const finished =
			runs.length === 0
				? held
				: (await findCheckoutRuns(root)).held.filter(selected);
		const heldCodes = await pMap(
			Map.groupBy(finished, (run) => run.projectName),
			([projectName, entries]) =>
				stopHeldProject(root, projectName, entries, sink),
			{ concurrency: STOP_CONCURRENCY },
		);
		return finish(lastFailure(heldCodes));
	}

	const targets = names.map((name) => {
		// The run whose app of that name is up, else any run that knows the name;
		// failing both, the first run, so `stopTarget` reports the unknown name.
		const run =
			runs.find((entry) =>
				entry.apps.some(
					(app) =>
						app.name === name &&
						app.pid !== undefined &&
						app.status !== "stopped",
				),
			) ??
			[...runs, ...held].find((entry) =>
				[...entry.apps, ...entry.services].some(
					(target) => target.name === name,
				),
			) ??
			[...runs, ...held][0];
		return { name, run };
	});

	// One at a time when a target may ask (an attached app, or one another run
	// started), so prompts never share stdin, or when a name is given twice.
	const mayAsk =
		!force &&
		sink.interactive &&
		targets.some(({ name, run }) =>
			run.apps.some(
				(app) => app.name === name && (app.attached || app.pid === undefined),
			),
		);
	const repeated = new Set(names).size < names.length;
	const codes = await pMap(
		targets,
		({ run, name }) => stopTarget(run, name, force, sink),
		{ concurrency: mayAsk || repeated ? 1 : STOP_CONCURRENCY },
	);
	return finish(lastFailure(codes));
}

export async function stopTarget(
	run: RunEntry,
	name: string,
	force: boolean,
	sink: StopSink = createStopSink(false),
): Promise<number> {
	const app = run.apps.find((entry) => entry.name === name);
	if (app) {
		const result = await stopApp(app, force, sink);
		if (result === STOP_EXIT.ok) {
			// Its run saw the exit as unasked (the signal came from here):
			// stopped is what happened.
			await patchRun(run.sessionId, {
				apps: [{ name: app.name, status: "stopped", exit: undefined }],
			});
		}
		return result;
	}

	const service = run.services.find((entry) => entry.name === name);
	if (service) return stopService(run, service, sink);

	const known = [...run.apps, ...run.services].map((entry) => entry.name);
	return sink.notFound(
		name,
		`"${name}" is not an app or service of this run.`,
		[`Known: ${known.join(", ") || "(none)"}`],
	);
}

async function stopApp(
	app: RunAppEntry,
	force: boolean,
	sink: StopSink,
): Promise<number> {
	if (app.status === "stopped") {
		return sink.alreadyStopped(app.name, `${app.name} is already stopped.`);
	}

	// Closing the attached app is by design what tears the rest of the run
	// down, so it cannot be a plain "stop one thing".
	if (app.attached && !force) {
		const accepted =
			sink.interactive &&
			(await confirm({
				question: `${app.name} holds the terminal. Stopping it stops the whole run.`,
				yes: "stop the run",
				no: "leave it running",
			}));
		if (!accepted) {
			return sink.refused(
				app.name,
				`${app.name} is the attached app; stopping it stops the whole run.`,
				["Pass --force to do it anyway."],
			);
		}
	}

	if (app.pid === undefined) {
		// Whatever holds the port of an app that never spawned is not this run's.
		if (app.status === "starting") {
			return sink.refused(
				app.name,
				`${app.name} is starting and has no process to stop yet; nothing was signalled.`,
				[`Run \`${cliName()} runs\` to see the current run.`],
			);
		}
		if (app.status === "failed") {
			return sink.alreadyStopped(
				app.name,
				`${app.name} failed and has no process of this run's to stop.`,
			);
		}
		// `reused`, or `ready` once the reused server passed its check.
		return stopReusedApp(app, force, sink);
	}

	const stopped =
		app.processIdentity &&
		(await terminateUnlessUnreadable(
			app.name,
			`${app.name}'s process`,
			app.pid,
			app.processIdentity,
			app.stopGraceMs ?? DEFAULT_STOP_GRACE_MS,
			app.stopDescendants === true,
			sink,
		));
	if (stopped === "refused") return STOP_EXIT.refused;
	if (!stopped) {
		return sink.refused(
			app.name,
			`${app.name}'s process (pid ${app.pid}) has exited or was replaced; nothing was signalled.`,
			[`Run \`${cliName()} runs\` to see the current run.`],
		);
	}
	// Its group is gone, yet a server it started in a group of its own may
	// still be exiting on its ports: a start straight after would find it.
	const ports = appPorts(app);
	const held = await waitForPortsReleased(ports, {
		timeoutMs: PORT_RELEASE_WAIT_MS,
	});
	if (held.length > 0) {
		const bin = cliName();
		return sink.stoppedWithWarning(
			app.name,
			`Stopped ${app.name}, but port${held.length === 1 ? "" : "s"} ${held.join(", ")} ${held.length === 1 ? "is" : "are"} still held.`,
			`\`${bin} doctor\` names the holder; the next \`${bin} dev\` stops one of this checkout's.`,
		);
	}
	return sink.stopped(app.name, `Stopped ${app.name}`);
}

/**
 * {@link terminateProcessGroup}, refusing when the process's identity cannot
 * be read: it may still run, so it is neither reported stopped nor gone.
 */
async function terminateUnlessUnreadable(
	target: string,
	what: string,
	pid: number,
	identity: string,
	graceMs: number,
	descendants: boolean,
	sink: StopSink,
): Promise<boolean | "refused"> {
	try {
		return await terminateProcessGroup(pid, identity, graceMs, {
			descendants,
		});
	} catch (error) {
		if (!(error instanceof ProcessIdentityUnreadable)) throw error;
		sink.refused(target, `${what}: ${error.message}.`, [
			`Check it with \`ps -p ${pid}\` and run \`${cliName()} stop\` again, or stop pid ${pid} yourself.`,
		]);
		return "refused";
	}
}

/**
 * An app this run reused rather than spawned.
 *
 * The process belongs to another terminal, so this is the takeover's kill path
 * and asks the same way before using it.
 */
async function stopReusedApp(
	app: RunAppEntry,
	force: boolean,
	sink: StopSink,
): Promise<number> {
	if (!force) {
		const accepted =
			sink.interactive &&
			(await confirm({
				question: `${app.name} on port ${app.port} was started by another terminal.`,
				yes: "stop it anyway",
				no: "leave it running",
			}));
		if (!accepted) {
			return sink.refused(
				app.name,
				`${app.name} is served by a process this run did not start.`,
				["Pass --force to stop whatever is holding the port."],
			);
		}
	}

	if (app.port === undefined) {
		return sink.refused(
			app.name,
			`Stop ${app.name} from its owning run or use dev --takeover.`,
		);
	}
	const { killPortOwner } = await import("../../core/process/port-owner");
	const released = await killPortOwner(app.port, {
		verbose: false,
		timeout: app.stopGraceMs,
	});
	return released
		? sink.stopped(app.name, `Stopped ${app.name}`)
		: sink.failed(app.name, `Could not free port ${app.port} for ${app.name}.`);
}

/**
 * Stop a service's container.
 *
 * `stop`, never `kill`: a `restart:` policy honours the first and can undo the
 * second. Nothing in buncargo brings a stopped container back (the watchdog
 * only ever tears down), so the service stays down until the next `dev`.
 */
async function stopService(
	run: RunEntry,
	service: RunServiceEntry,
	sink: StopSink,
): Promise<number> {
	// Its stack's CLI runs it as part of a whole; one piece cannot be stopped.
	if (service.stack) {
		return sink.refused(
			service.name,
			`${service.name} is part of the ${service.stack} stack; stop the run to stop it.`,
		);
	}
	// The entry records which backend started this service and the binary it
	// was started through. Only that: probing every runtime for the project
	// reaches containers this entry never recorded.
	const { container: recorded } = service;
	if (!recorded) {
		return sink.refused(
			service.name,
			`${run.projectName}'s entry records no container for ${service.name}; nothing was stopped.`,
			[`Stop the whole run with \`${cliName()} stop --all\`.`],
		);
	}

	const {
		buncargoContainersOn,
		getContainerRuntimeAdapter,
		stopBuncargoContainers,
		withProjectLifecycleLock,
	} = await import("../../container-runtime");
	const runtime = getContainerRuntimeAdapter(recorded.runtime, {
		binary: recorded.binary,
	});
	return withProjectLifecycleLock(run.projectName, run.root, async () => {
		try {
			const containers = (await buncargoContainersOn(runtime)).filter(
				(container) =>
					container.project === run.projectName &&
					container.service === recorded.service,
			);
			if (containers.length > 0) {
				await stopBuncargoContainers(containers, [runtime]);
				// So the run that notices its service stopped can say who did it.
				await recordEvents([
					{
						kind: "services",
						at: new Date().toISOString(),
						projectName: run.projectName,
						root: run.root,
						runtime: recorded.runtime,
						reason: "stopped",
						services: [recorded.service ?? service.name],
						owner: removalOwner(run),
						by: removalActor(),
					},
				]);
			}
			// One service, one container, however many sessions are looking at it:
			// mark it stopped in each of theirs.
			const sharing = (await findRunsByRoot(run.root)).filter(
				(owner) =>
					owner.projectName === run.projectName &&
					owner.services.some((entry) => entry.name === service.name),
			);
			await Promise.all(
				sharing.map((owner) =>
					patchRun(owner.sessionId, {
						services: [{ name: service.name, status: "stopped" }],
					}),
				),
			);
			return sink.stopped(service.name, `Stopped ${service.name}`);
		} catch (error) {
			return sink.failed(
				service.name,
				`Could not stop ${service.name}: ${getErrorMessage(error)}`,
			);
		}
	});
}

/**
 * Stop everything this run owns.
 *
 * Signals the `buncargo dev` process rather than its children, so the run
 * performs its own teardown (releasing host routes, withdrawing its registry
 * entry, stopping tunnels) instead of being dismantled from outside. The
 * containers are removed here because that run releases them to the
 * watchdog's idle hold rather than stopping them itself, and "stop the run"
 * from the menu bar means now.
 */
async function stopWholeRun(
	run: RunEntry,
	force: boolean,
	sink: StopSink,
): Promise<number> {
	// A detached run has no terminal showing its servers: there is nobody to
	// warn, and asking would teach agents to pass --force everywhere.
	if (!force && !run.detached) {
		const accepted =
			sink.interactive &&
			(await confirm({
				question: `Stop ${run.projectName}? This kills dev servers in another terminal.`,
				yes: "stop it",
				no: "leave it running",
			}));
		if (!accepted) {
			return sink.refused(
				run.projectName,
				`Refusing to stop ${run.projectName} without confirmation.`,
				[
					sink.interactive
						? "Pass --force to stop it anyway."
						: "It runs in someone's terminal: leave it running. Pass --force only when the user asked to stop it.",
				],
			);
		}
	}

	// Loaded while the run shuts down: the teardown below needs it.
	const containerRuntime = import("../../container-runtime");
	const stopped =
		run.processIdentity &&
		(await terminateUnlessUnreadable(
			run.projectName,
			`${run.projectName}'s run process`,
			run.pid,
			run.processIdentity,
			runStopGraceMs(run),
			false,
			sink,
		));

	if (stopped === "refused") return STOP_EXIT.refused;
	if (!stopped) {
		// Ended between the read and the signal: what it left in the hold is
		// the caller's next step, as for any finished run.
		if (await runEnded(run)) {
			return sink.alreadyStopped(
				run.projectName,
				`${run.projectName}'s run had already ended.`,
			);
		}
		return sink.refused(
			run.projectName,
			`${run.projectName}'s run process (pid ${run.pid}) has exited or was replaced; nothing was signalled.`,
			[`Run \`${cliName()} runs\` to see what is active.`],
		);
	}

	const { withProjectLifecycleLock } = await containerRuntime;
	return withProjectLifecycleLock(run.projectName, run.root, async () => {
		// A second session in this checkout keeps the containers, as it does
		// for a library `stop()`.
		const { live, held } = await findCheckoutRuns(run.root);
		if (runsKeepingServices(live, run).length > 0) {
			return sink.stopped(
				run.projectName,
				`Stopped ${run.projectName}; services retained for another active run`,
			);
		}
		// Only what the entry records: probing every runtime for the project
		// would `down` a stack another run left in its idle hold. The project's
		// finished runs whose containers all come down with these hold nothing
		// afterwards, so they retire with it.
		const downed = recordedContainerRuntimes(run);
		const sharing = held.filter(
			(other) =>
				other.sessionId !== run.sessionId &&
				other.projectName === run.projectName &&
				heldOnlyOn(other, downed),
		);
		// Its entry as it is now: released on its way out, or gone.
		const ended =
			held.find((other) => other.sessionId === run.sessionId) ?? run;

		const tornDown = await tearDown(
			run.root,
			run.projectName,
			[ended, ...sharing],
			sink,
		);
		return tornDown
			? sink.stopped(run.projectName, `Stopped ${run.projectName}`)
			: STOP_EXIT.failed;
	});
}

/** Whether a run's entry is gone, or no longer live: released or crashed. */
async function runEnded(run: RunEntry): Promise<boolean> {
	const { live } = await findCheckoutRuns(run.root);
	return !live.some((entry) => entry.sessionId === run.sessionId);
}

/**
 * Take down the containers finished runs of one project left: released into
 * the idle hold, or crashed inside the grace. Nobody is watching them, so
 * nothing is asked; a live run of the project in this checkout keeps them,
 * exactly as it would keep a stopped run's.
 */
async function stopHeldProject(
	root: string,
	projectName: string,
	held: readonly RunEntry[],
	sink: StopSink,
): Promise<number> {
	const { withProjectLifecycleLock } = await import("../../container-runtime");
	return withProjectLifecycleLock(projectName, root, async () => {
		// Read again under the lock: a run may have claimed these since.
		const fresh = await findCheckoutRuns(root);
		if (runsKeepingServices(fresh.live, { projectName }).length > 0) {
			sink.info(
				`Kept ${projectName}'s containers: another run in ${root} uses them.`,
			);
			return STOP_EXIT.ok;
		}
		// An entry that records neither a container nor a stack names nothing to
		// take down, and retiring it would hide whatever it held from the sweep.
		const sessions = new Set(held.map((run) => run.sessionId));
		const entries = fresh.held.filter(
			(run) =>
				sessions.has(run.sessionId) &&
				(run.stacks?.length || run.services.some((s) => s.container)),
		);
		if (entries.length === 0) return STOP_EXIT.ok;
		if (!(await tearDown(root, projectName, entries, sink)))
			return STOP_EXIT.failed;
		return sink.stopped(
			projectName,
			`Stopped ${projectName}'s containers, left by a finished run`,
		);
	});
}

/**
 * `down` the project on every runtime the entries record, stop their
 * integration stacks, then retire the entries: nothing is left to hold.
 * False, retiring nothing, when a teardown failed.
 */
async function tearDown(
	root: string,
	projectName: string,
	runs: readonly RunEntry[],
	sink: StopSink,
): Promise<boolean> {
	// Before the teardown: a claim a new job writes meanwhile is its own.
	const claims = readAllOffsetClaims();
	const removed: string[] = [];
	const [
		{ getContainerRuntimeAdapter },
		{ runStackDowns, withdrawStoppedRoutes },
	] = await Promise.all([
		import("../../container-runtime"),
		import("../../container-runtime/sweep"),
	]);
	try {
		const services = runs.flatMap((run) => run.services);
		for (const { runtime, binary } of recordedContainerRuntimes({ services })) {
			const adapter = getContainerRuntimeAdapter(runtime, { binary });
			await adapter.down({ root, projectName, verbose: false });
			removed.push(adapter.name);
		}
		for (const run of runs) {
			await runStackDowns(run, (stack) => void removed.push(stack.name));
		}
	} catch (error) {
		sink.failed(
			projectName,
			`Could not remove ${projectName}'s containers: ${getErrorMessage(error)}`,
			[`Fix the runtime and run \`${cliName()} stop --all\` again.`],
		);
		return false;
	} finally {
		const at = new Date().toISOString();
		const by = removalActor();
		await recordEvents(
			removed.map((runtime) => ({
				kind: "containers" as const,
				at,
				projectName,
				root,
				runtime,
				reason: "stopped",
				owner: removalOwner(runs[0]),
				by,
			})),
		);
	}

	await retireRuns(runs);

	// The claims belong to whichever stack used them. Nothing removed (an
	// app-only run), or an entry of the project still holding containers,
	// means that stack is still standing, and so is its claim.
	if (removed.length === 0) return true;
	const remaining = await findCheckoutRuns(root).catch(() => undefined);
	if (remaining === undefined) return true;
	const standing = [...remaining.live, ...remaining.held].some(
		(run) => run.projectName === projectName,
	);
	if (standing) return true;

	await withdrawStoppedRoutes(root, runs[0].pid);
	// The run on record whose claims these are: the one that started last.
	const owner = runs.reduce((newest, run) =>
		run.startedAt > newest.startedAt ? run : newest,
	);
	await releaseSuffixedClaimsOf(
		{ projectName, root },
		claims,
		owner,
		Date.now(),
	);
	return true;
}
