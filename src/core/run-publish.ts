import { getErrorMessage, typedSwitch } from "hanzio";
import { serviceContainerName } from "../container-runtime/container-name";
import type {
	BuncargoIntegration,
	ContainerRuntimeName,
	NamedHost,
	PortAllocationMode,
	ResolvedApp,
	ResolvedService,
} from "../types";
import { environmentOpenUrl, preferredAppUrl } from "./app-url";
import { sameCheckoutPath } from "./canonical-path";
import { readGitBranch } from "./git-branch";
import { allocatedExtraPorts } from "./port-allocation";
import type { StartDevServersOptions } from "./process/dev-servers";
import type { CapturedValue } from "./process/output-capture";
import { warmPathOf } from "./process/warm-up";
import { readProcessIdentitiesAsync } from "./process-identity";
import {
	buildRunEntryAsync,
	describeRun,
	findRunsByRoot,
	patchRunBatch,
	type RunAppEntry,
	type RunAppStatus,
	type RunDetailEntry,
	type RunEntry,
	type RunPatch,
	type RunSeedEntry,
	type RunServiceEntry,
	type RunServiceStatus,
} from "./run-registry";
import { detachedRunMode, hostsMode } from "./runtime-flags";
import { describeService } from "./service-identity";
import { defaultServiceProtocol } from "./service-presets";
import { formatWarn } from "./style";
import { DETACHED_IDLE_LIMIT_MS } from "./watchdog-constants";

/**
 * Publishing a run and its apps into the run registry.
 *
 * The entry records a *process*: its pid, the interpreter that started it,
 * the apps it chose to spawn. The environment's claim (`run-claim.ts`) is the
 * smaller entry a run publishes before its containers exist; this is the one
 * it publishes once it knows which apps it runs, on the same session.
 *
 * Every function here swallows its own failures. The registry is what powers
 * `runs`, `stop` and the menu bar; none of them is worth failing a dev run
 * over, and a run that started servers but could not write a status file is
 * still a working dev environment.
 */

/**
 * The part of a `DevEnvironment` a run entry is built from.
 *
 * Structural rather than `DevEnvironment<...>` with its keys widened: the
 * environment's app/service key positions appear in both parameter and return
 * types, so a widened version of it is not a supertype of a specific one. This
 * lists what is read and nothing else.
 */
export interface RunSource {
	/** The session the environment already claimed its containers under. */
	readonly sessionId: string;
	readonly containerRuntime?: ContainerRuntimeName;
	readonly containerRuntimeBinary?: string;
	readonly projectPrefix: string;
	readonly projectName: string;
	readonly projectSuffix?: string;
	readonly profile?: string;
	readonly root: string;
	readonly isWorktree: boolean;
	readonly portMode?: PortAllocationMode;
	readonly ports: object;
	readonly urls: object;
	readonly loopbackUrls: object;
	readonly publicUrls: object;
	readonly services: Readonly<Record<string, ResolvedService>>;
	/** Integrations record their own fields on each app's entry, by name (`integrations.expo`). */
	readonly integrations?: readonly BuncargoIntegration[];
	readonly workspaceId?: string;
	details?(): Record<string, string>;
	/** Non-secret shared env vars (`exportEnv`, integrations) published for linked checkouts. */
	exportedEnv?(selection?: {
		apps?: readonly string[];
		services?: readonly string[];
		production?: boolean;
	}): Record<string, string>;
	readonly hosts: {
		readonly active: boolean;
		readonly tld: string;
		readonly plan: readonly NamedHost[];
		readonly mode: "loopback" | "tailscale";
		readonly tailscaleUrls: Readonly<Record<string, string>>;
	} | null;
	resolvePrimaryApp(selected?: readonly string[]): string | undefined;
}

function reportFailure(action: string, error: unknown): void {
	const message = getErrorMessage(error);
	console.warn(formatWarn(`Could not ${action} the run registry: ${message}`));
}

/** The run's labelled values, as registry rows; best-effort like the rest. */
function runDetails(env: Pick<RunSource, "details">): {
	details?: RunDetailEntry[];
} {
	try {
		const values = env.details?.() ?? {};
		const details = Object.entries(values).map(([label, value]) => ({
			label,
			value,
		}));
		return details.length > 0 ? { details } : {};
	} catch {
		return {};
	}
}

/** Non-secret exported env for linked checkouts; best-effort like details. */
function runExports(
	env: Pick<RunSource, "exportedEnv">,
	selection?: {
		apps?: readonly string[];
		services?: readonly string[];
		production?: boolean;
	},
): {
	exports?: Record<string, string>;
} {
	try {
		const values = env.exportedEnv?.(selection) ?? {};
		return Object.keys(values).length > 0 ? { exports: values } : {};
	} catch {
		return {};
	}
}

/**
 * What each integration records about one app, under the integration's name,
 * or nothing when none records anything.
 */
function integrationFields(
	env: RunSource,
	name: string,
	config: ResolvedApp,
	port: number | undefined,
): Pick<RunAppEntry, "integrations"> {
	const integrations: Record<string, Record<string, unknown>> = {};

	for (const integration of env.integrations ?? []) {
		const fields = integration.describeApp?.({
			name,
			config,
			port,
			root: env.root,
			workspaceId: env.workspaceId ?? "",
		});
		if (fields) integrations[integration.name] = fields;
	}

	return Object.keys(integrations).length > 0 ? { integrations } : {};
}

/**
 * Each app's and service's named hostname: the planned `.localhost` name, or
 * in tailscale mode the machine name of each app Tailscale serves (services
 * are not served there, and BuncargoBar opens a hostname-less one on loopback).
 */
function namedHostnames(hosts: RunSource["hosts"]): Map<string, string> {
	if (hosts?.mode === "tailscale") {
		return new Map(
			Object.entries(hosts.tailscaleUrls).map(([name, url]) => [
				name,
				new URL(url).hostname,
			]),
		);
	}

	return new Map(
		(hosts?.plan ?? []).map((entry) => [entry.name, entry.hostname]),
	);
}

// `RunSource` types the maps as `object` (see its doc); they are keyed by app
// and service name.
function endpointMaps(env: RunSource) {
	return {
		ports: env.ports as Record<string, number>,
		urls: env.urls as Record<string, string>,
		loopbackUrls: env.loopbackUrls as Record<string, string>,
		publicUrls: env.publicUrls as Record<string, string>,
		hostnameFor: namedHostnames(env.hosts),
	};
}

function appEntries(
	env: RunSource,
	input: {
		apps: Readonly<Record<string, ResolvedApp>>;
		statusFor: (name: string) => RunAppStatus;
		attached?: string;
	},
): RunAppEntry[] {
	const { ports, urls, loopbackUrls, publicUrls, hostnameFor } =
		endpointMaps(env);

	return Object.entries(input.apps).flatMap(([name, app]) => {
		const port = ports[name];
		// The registry records only a worker's kind; an app with a port is a server.
		const kind = app.port === undefined ? ("worker" as const) : undefined;
		if (port === undefined && kind === undefined) return [];

		const loopbackUrl =
			port === undefined
				? undefined
				: (loopbackUrls[name] ?? `http://localhost:${port}`);
		return [
			{
				name,
				kind,
				protocol: app.port === undefined ? "http" : app.exposeProtocol,
				port,
				attached: input.attached === name ? true : undefined,
				url: urls[name] ?? loopbackUrl,
				loopbackUrl,
				publicUrl: publicUrls[name],
				openUrl: preferredAppUrl(
					{
						url: urls[name] ?? loopbackUrl,
						loopbackUrl,
						publicUrl: publicUrls[name],
						entryPath: app.entryPath,
					},
					env.hosts?.active ?? false,
				),
				hostname: hostnameFor.get(name),
				...integrationFields(env, name, app, port),
				exclusive: app.exclusive,
				stopGraceMs: app.stopGraceMs,
				warm: app.warm?.length ? app.warm.map(warmPathOf) : undefined,
				...extraPortFields(name, app, ports, env.portMode),
				status: input.statusFor(name),
			},
		];
	});
}

/** What `stop <app>` needs to stop and wait for what an app runs besides its port. */
function extraPortFields(
	name: string,
	app: ResolvedApp,
	ports: Readonly<Record<string, number>>,
	portMode?: PortAllocationMode,
): Pick<RunAppEntry, "extraPorts" | "stopDescendants"> {
	const extraPorts = allocatedExtraPorts({ [name]: app }, ports, portMode);
	return {
		extraPorts: extraPorts.length > 0 ? extraPorts : undefined,
		stopDescendants: app.stopDescendants || undefined,
	};
}

function serviceEntries(
	env: RunSource,
	status: RunServiceStatus,
	serviceNames?: readonly string[],
): RunServiceEntry[] {
	const { ports, urls, loopbackUrls, publicUrls, hostnameFor } =
		endpointMaps(env);

	return Object.entries(env.services)
		.filter(([name]) => !serviceNames || serviceNames.includes(name))
		.flatMap(([name, service]) => {
			const port = ports[name];

			const identity =
				port === undefined
					? { preset: undefined, tablePlusUrl: undefined }
					: describeService({
							name,
							service,
							port,
							projectName: env.projectName,
						});
			const loopbackUrl =
				port === undefined
					? undefined
					: (loopbackUrls[name] ?? `http://localhost:${port}`);
			return [
				{
					name,
					kind: service.kind === "job" ? ("job" as const) : undefined,
					preset: identity.preset,
					protocol:
						service.port === undefined
							? defaultServiceProtocol(service.preset)
							: service.exposeProtocol,
					stack: service.kind === "external" ? service.stack : undefined,
					container:
						env.containerRuntime && service.kind !== "external"
							? {
									runtime: env.containerRuntime,
									binary: env.containerRuntimeBinary,
									service: service.serviceName,
									name: serviceContainerName(
										env.containerRuntime,
										env.projectName,
										service,
									),
								}
							: undefined,
					port,
					url: urls[name] ?? loopbackUrl,
					loopbackUrl,
					publicUrl: publicUrls[name],
					hostname: hostnameFor.get(name),
					tablePlusUrl: identity.tablePlusUrl,
					status,
				},
			];
		});
}

interface PublishRunInput {
	serviceNames?: readonly string[];
	/** Apps this run is responsible for, spawned or reused. */
	apps: Readonly<Record<string, ResolvedApp>>;
	/** Apps served by someone else, so this run cannot stop them. */
	reusedNames?: readonly string[];
	attached?: string;
	/**
	 * Defaults to `ready`: a run publishes itself after `env.start({ wait: true })`
	 * has waited for every container, so by then they are up by construction.
	 */
	serviceStatus?: RunServiceStatus;
	/** The config's tasks, which BuncargoBar offers to run. */
	tasks?: Readonly<Record<string, { readonly description?: string }>>;
	/** Whether apps run in production build mode. */
	production?: boolean;
	/** See {@link RunEntry.seedPlanned}. */
	seedPlanned?: boolean;
}

/**
 * A detached run's marks: `detached`, and its idle limit unless it was
 * started with `--keep`. Not in Tailscale mode, where named hosts are served
 * by Tailscale and no request passes buncargo's proxy to be counted.
 */
function detachedFields(
	hosts: RunSource["hosts"],
): Pick<RunEntry, "detached" | "idleLimitMs"> {
	const mode = detachedRunMode();
	if (mode === undefined) return {};

	const limited =
		mode === "idle-limit" && (hosts?.mode ?? hostsMode()) !== "tailscale";
	return {
		detached: true,
		...(limited ? { idleLimitMs: DETACHED_IDLE_LIMIT_MS } : {}),
	};
}

/** Write this run into the registry. Returns the entry, or `undefined` on failure. */
export async function publishCurrentRun(
	env: RunSource,
	input: PublishRunInput,
): Promise<RunEntry | undefined> {
	try {
		return await writeRun(env, input);
	} catch (error) {
		reportFailure("write", error);
		return undefined;
	}
}

/**
 * Build and store the entry.
 *
 * Split out so {@link publishCurrentRun} can wrap *construction* too: reading
 * URLs and git state off a half-built environment is as capable of throwing as
 * the write is, and neither may take a dev run down.
 */
async function writeRun(
	env: RunSource,
	input: PublishRunInput,
): Promise<RunEntry> {
	const reused = new Set(input.reusedNames ?? []);

	const entry: RunEntry = {
		...(await buildRunEntryAsync({
			sessionId: env.sessionId,
			projectPrefix: env.projectPrefix,
			projectName: env.projectName,
			suffix: env.projectSuffix,
			profile: env.profile,
			root: env.root,
			isWorktree: env.isWorktree,
		})),
		branch: readGitBranch(env.root),
		...detachedFields(env.hosts),
		primaryApp: env.resolvePrimaryApp(Object.keys(input.apps)),
		hosts: env.hosts ? { active: env.hosts.active, tld: env.hosts.tld } : null,
		...(input.seedPlanned ? { seedPlanned: true } : {}),
		apps: appEntries(env, {
			apps: input.apps,
			attached: input.attached,
			statusFor: (name) => (reused.has(name) ? "reused" : "starting"),
		}),
		services: serviceEntries(
			env,
			input.serviceStatus ?? "ready",
			input.serviceNames,
		),
		...runExports(env, {
			apps: Object.keys(input.apps),
			services: input.serviceNames,
			production: input.production,
		}),
		...runDetails(env),
		...(input.tasks && Object.keys(input.tasks).length > 0
			? {
					tasks: Object.entries(input.tasks).map(([name, task]) => ({
						name,
						...(task.description ? { description: task.description } : {}),
					})),
				}
			: {}),
	};

	await describeRun(entry);

	return entry;
}

/** The part of an environment a patch needs: which session to write to. */
interface RunSession {
	readonly sessionId: string;
}

interface PendingPatch {
	patch: RunPatch;
	identify: boolean;
	resolve(): void;
}

interface PatchQueue {
	pending: PendingPatch[];
	running: Promise<void>;
}

const pendingPatches = new Map<string, PatchQueue>();

/** Fill in the birth identity of each app pid in the batch's `identify` patches, in one read. */
async function attachIdentities(batch: readonly PendingPatch[]): Promise<void> {
	const identifying = batch.filter((item) => item.identify);
	const apps = identifying.flatMap((item) => item.patch.apps ?? []);
	const pids = apps.flatMap((app) => (app.pid === undefined ? [] : [app.pid]));
	const identities = await readProcessIdentitiesAsync(pids);

	for (const app of apps) {
		if (app.pid !== undefined) app.processIdentity = identities.get(app.pid);
	}
}

/** Coalesce one turn's spawn/status events; later batches stay ordered. */
function enqueue(
	sessionId: string,
	patch: RunPatch,
	identify = false,
): Promise<void> {
	let queue = pendingPatches.get(sessionId);
	if (!queue) {
		queue = { pending: [], running: Promise.resolve() };
		pendingPatches.set(sessionId, queue);
		const current = queue;
		current.running = new Promise<void>((resolve) =>
			setImmediate(resolve),
		).then(async () => {
			try {
				while (current.pending.length > 0) {
					const batch = current.pending.splice(0);
					try {
						await attachIdentities(batch);
						await patchRunBatch(
							sessionId,
							batch.map((item) => item.patch),
						);
					} catch (error) {
						reportFailure("update", error);
					} finally {
						for (const item of batch) item.resolve();
					}
				}
			} finally {
				pendingPatches.delete(sessionId);
			}
		});
	}
	return new Promise((resolve) =>
		queue?.pending.push({ patch, identify, resolve }),
	);
}

/** Wait for observational writes before ending the session. Claims remain immediate. */
export async function flushRunPatches(run: RunSession): Promise<void> {
	await pendingPatches.get(run.sessionId)?.running;
}

export async function patchCurrentRun(
	run: RunSession,
	patch: RunPatch,
): Promise<void> {
	await enqueue(run.sessionId, patch);
}

/** Mark every named app with one status, e.g. all of wave 1 becoming `ready`. */
export async function markApps(
	run: RunSession,
	names: readonly string[],
	status: RunAppStatus,
): Promise<void> {
	if (names.length === 0) return;
	await patchCurrentRun(run, {
		apps: names.map((name) => ({ name, status })),
	});
}

/**
 * Record the seed's state: running, or how it ended (`status` reads it).
 * Queued like the app rows, so a seed's end never lands before its start.
 */
export async function recordRunSeed(
	run: RunSession,
	seed: RunSeedEntry,
): Promise<void> {
	await patchCurrentRun(run, { seed });
}

/**
 * Put each named app's row back to `starting` for a restart about to replace
 * its process, whatever the row says (see {@link RunPatch.restarting}).
 * Written by the run as the restart begins, before the old process is
 * retired, so its readiness can only come after; `buncargo restart` waits
 * for this rather than writing it.
 */
async function markAppsRestarting(
	run: RunSession,
	names: readonly string[],
): Promise<void> {
	if (names.length === 0) return;
	await patchCurrentRun(run, { restarting: [...names] });
}

/**
 * Record a spawned app's pid together with its birth identity.
 *
 * `stop` refuses to signal an app whose entry has no identity, since a bare
 * pid may by then belong to something else. A pid recorded alone would make
 * the menu bar's Stop refuse the app.
 */
export async function recordAppSpawn(
	run: RunSession,
	name: string,
	pid: number,
	attached: boolean,
): Promise<void> {
	await enqueue(
		run.sessionId,
		{
			apps: [
				{
					name,
					pid,
					attached: attached || undefined,
				},
			],
		},
		true,
	);
}

/**
 * What the spawner reports, recorded on the run's app rows: one rule for
 * `buncargo dev` and a library `start()`. Each write is queued, never
 * awaited: nothing about starting servers may wait on a status file.
 */
export function appRowEvents(
	run: RunSession,
): Required<Pick<StartDevServersOptions, "onAppPhase" | "onMilestone">> {
	return {
		onMilestone: (name, pid, { text, failed }) => {
			const at = new Date().toISOString();
			void patchCurrentRun(run, {
				milestones: [
					failed
						? { app: name, pid, text, at, failed }
						: { app: name, pid, text, at },
				],
			});
		},
		onAppPhase: (name, life, previous) => {
			// A new pid: spawned, or a server its launcher detached.
			if (life.pid !== undefined && life.pid !== previous.pid) {
				void recordAppSpawn(run, name, life.pid, life.attached);
			}

			if (life.phase === previous.phase && life.end === previous.end) return;
			typedSwitch(life.phase, {
				starting: () => {},
				reused: () => {},
				ready: () => {
					void markApps(run, [name], "ready");
				},
				restarting: () => {
					void markAppsRestarting(run, [name]);
				},
				down: () => {
					const status = life.end?.verdict ?? "stopped";
					// Crashed or killed, rather than stopped: `status` says so.
					if (life.end?.unasked) {
						void patchCurrentRun(run, {
							apps: [{ name, status, exit: life.end.detail }],
						});
					} else void markApps(run, [name], status);
				},
			});
		},
	};
}

/**
 * Record each app's public URL and what "open" now means for it, once
 * tunnels have opened: the run was published before they had URLs, so
 * BuncargoBar would otherwise keep opening loopback.
 */
export async function recordAppUrls(
	env: RunSession &
		Pick<
			RunSource,
			"urls" | "loopbackUrls" | "publicUrls" | "hosts" | "exportedEnv"
		> & {
			readonly apps?: object;
		},
	names: readonly string[],
): Promise<void> {
	const apps = names.flatMap((name) => {
		const publicUrl = (env.publicUrls as Record<string, string | undefined>)[
			name
		];
		if (!publicUrl) return [];

		return [{ name, publicUrl, openUrl: environmentOpenUrl(env, name) }];
	});

	if (apps.length > 0) {
		await patchCurrentRun(env, { apps, ...runExports(env) });
	}
}

/**
 * Record a captured value: in `captures`, and as the app's `publicUrl` when
 * it is one, so BuncargoBar shows the preview URL like a tunnel's. Refreshes
 * the labelled rows too, since those are mostly captures. A `secret` capture
 * is not recorded at all.
 */
export async function recordRunCapture(
	env: RunSession &
		Pick<RunSource, "details" | "exportedEnv"> & {
			readonly apps: Readonly<Record<string, ResolvedApp>>;
		},
	app: string,
	captured: CapturedValue,
): Promise<void> {
	if (env.apps[app]?.captures?.[captured.name]?.secret) return;
	const { details } = runDetails(env);
	const { exports } = runExports(env);
	const captures = { [captured.name]: captured.value };
	const recorded: RunPatch = typedSwitch(captured.as, {
		event: () => ({}),
		value: () => ({ captures }),
		publicUrl: () => ({
			captures,
			apps: [{ name: app, publicUrl: captured.value, openUrl: captured.value }],
		}),
	});
	await patchCurrentRun(env, {
		...recorded,
		...(exports ? { exports } : {}),
		...(details ? { details } : {}),
	});
}

/**
 * Adopt the captures of this checkout's live run, for a command in another
 * process (`env`, `generate`, `wait`) that should see what `dev` captured.
 * Returns them; the newest run wins when several are live.
 */
export async function adoptLiveCaptures(
	env: {
		root: string;
		captured: Readonly<Record<string, string>>;
		setPublicUrls?(urls: Record<string, string>): void;
	},
	preloadedRuns?: readonly RunEntry[],
): Promise<Record<string, string>> {
	try {
		const source =
			preloadedRuns?.filter((run) => sameCheckoutPath(run.root, env.root)) ??
			(await findRunsByRoot(env.root));
		const runs = source
			.filter((run) => run.suffix === undefined)
			.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
		const captures: Record<string, string> = Object.assign(
			{},
			...runs.map((run) => run.captures ?? {}),
		);
		Object.assign(env.captured as Record<string, string>, captures);
		// Captured and tunnel public URLs alike, as the run published them.
		env.setPublicUrls?.(
			Object.fromEntries(
				runs.flatMap((run) =>
					run.apps.flatMap((app) =>
						app.publicUrl ? [[app.name, app.publicUrl] as const] : [],
					),
				),
			),
		);
		return captures;
	} catch {
		return {};
	}
}
