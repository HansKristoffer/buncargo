import { getErrorMessage, typedSwitch } from "hanzio";
import { serviceContainerName } from "../container-runtime/container-name";
import type {
	AnyDevEnvironment,
	BuncargoIntegration,
	ContainerRuntimeName,
	NamedHost,
	PortAllocationMode,
	ResolvedApp,
	ResolvedService,
} from "../types";
import {
	environmentOpenUrl,
	type OpenUrlSource,
	preferredAppUrl,
} from "./app-url";
import { canonicalCheckoutPath } from "./canonical-path";
import { readGitBranch } from "./git-branch";
import { allocatedExtraPorts } from "./port-allocation";
import type { StartDevServersOptions } from "./process/dev-servers";
import type { CapturedValue } from "./process/output-capture";
import { warmPathOf } from "./process/warm-up";
import { readProcessIdentitiesAsync } from "./process-identity";
import {
	buildRunEntryAsync,
	describeRun,
	groupRunsByCheckout,
	patchRunBatch,
	type RunAppEntry,
	type RunAppStatus,
	type RunDetailEntry,
	type RunEntry,
	type RunPatch,
	type RunServiceEntry,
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

/** What a run publishes the exported env of; all of it without one. */
interface ExportSelection {
	apps?: readonly string[];
	services?: readonly string[];
	production?: boolean;
}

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
	readonly portMode: PortAllocationMode;
	readonly ports: Readonly<Record<string, number>>;
	readonly urls: Readonly<Record<string, string>>;
	readonly loopbackUrls: Readonly<Record<string, string>>;
	readonly publicUrls: Readonly<Record<string, string | undefined>>;
	readonly services: Readonly<Record<string, ResolvedService>>;
	/** Integrations record their own fields on each app's entry, by name (`integrations.expo`). */
	readonly integrations?: readonly BuncargoIntegration[];
	readonly workspaceId: string;
	details(): Record<string, string>;
	/** Non-secret shared env vars (`exportEnv`, integrations) published for linked checkouts. */
	exportedEnv?(selection?: ExportSelection): Record<string, string>;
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
		const details = Object.entries(env.details()).map(([label, value]) => ({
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
	selection?: ExportSelection,
): { exports?: Record<string, string> } {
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
			workspaceId: env.workspaceId,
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

/** Where each app and service is reached, by name, as its row records it. */
function endpointReader(env: RunSource) {
	const hostnames = namedHostnames(env.hosts);

	return (name: string) => {
		const port = env.ports[name];
		const loopbackUrl =
			port === undefined
				? undefined
				: (env.loopbackUrls[name] ?? `http://localhost:${port}`);
		return {
			port,
			url: env.urls[name] ?? loopbackUrl,
			loopbackUrl,
			publicUrl: env.publicUrls[name],
			hostname: hostnames.get(name),
		};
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
	const endpointOf = endpointReader(env);

	return Object.entries(input.apps).flatMap(([name, app]) => {
		const endpoint = endpointOf(name);
		// The registry records only a worker's kind; an app with a port is a server.
		const kind = app.port === undefined ? ("worker" as const) : undefined;
		if (endpoint.port === undefined && kind === undefined) return [];

		const extraPorts = allocatedExtraPorts(
			{ [name]: app },
			env.ports,
			env.portMode,
		);
		return [
			{
				name,
				kind,
				protocol: app.port === undefined ? "http" : app.exposeProtocol,
				attached: input.attached === name ? true : undefined,
				...endpoint,
				openUrl: preferredAppUrl(
					{ ...endpoint, entryPath: app.entryPath },
					env.hosts?.active ?? false,
				),
				...integrationFields(env, name, app, endpoint.port),
				exclusive: app.exclusive,
				stopGraceMs: app.stopGraceMs,
				warm: app.warm?.length ? app.warm.map(warmPathOf) : undefined,
				extraPorts: extraPorts.length > 0 ? extraPorts : undefined,
				stopDescendants: app.stopDescendants || undefined,
				status: input.statusFor(name),
			},
		];
	});
}

/**
 * The rows of the selected services. They read `ready`: a run publishes itself
 * after `env.start({ wait: true })` has waited for every container.
 */
function serviceEntries(
	env: RunSource,
	serviceNames: readonly string[],
): RunServiceEntry[] {
	const endpointOf = endpointReader(env);

	return Object.entries(env.services)
		.filter(([name]) => serviceNames.includes(name))
		.map(([name, service]) => {
			const endpoint = endpointOf(name);
			const { preset, tablePlusUrl } = describeService({
				name,
				service,
				port: endpoint.port,
				projectName: env.projectName,
			});
			return {
				name,
				kind: service.kind === "job" ? "job" : undefined,
				preset,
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
				...endpoint,
				tablePlusUrl,
				status: "ready",
			};
		});
}

interface PublishRunInput {
	serviceNames: readonly string[];
	/** Apps this run is responsible for, spawned or reused. */
	apps: Readonly<Record<string, ResolvedApp>>;
	/** Apps served by someone else, so this run cannot stop them. */
	reusedNames?: readonly string[];
	attached?: string;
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
	const reused = new Set(input.reusedNames);
	const tasks = Object.entries(input.tasks ?? {}).map(([name, task]) => ({
		name,
		description: task.description || undefined,
	}));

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
		seedPlanned: input.seedPlanned || undefined,
		apps: appEntries(env, {
			apps: input.apps,
			attached: input.attached,
			statusFor: (name) => (reused.has(name) ? "reused" : "starting"),
		}),
		services: serviceEntries(env, input.serviceNames),
		...runExports(env, {
			apps: Object.keys(input.apps),
			services: input.serviceNames,
			production: input.production,
		}),
		...runDetails(env),
		tasks: tasks.length > 0 ? tasks : undefined,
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
	resolve(): void;
}

/** Each session's patches still to write, and the write that empties them. */
const patchQueues = new Map<
	string,
	{ pending: PendingPatch[]; drained: Promise<void> }
>();

/** Fill in the birth identity of each app pid the batch records, in one read. */
async function attachIdentities(batch: readonly PendingPatch[]): Promise<void> {
	const apps = batch.flatMap(({ patch }) => patch.apps ?? []);
	const pids = apps.flatMap((app) => app.pid ?? []);
	const identities = await readProcessIdentitiesAsync(pids);

	for (const app of apps) {
		if (app.pid !== undefined) app.processIdentity = identities.get(app.pid);
	}
}

/** Write a session's patches, all that are pending at a time, in order. */
async function drain(
	sessionId: string,
	pending: PendingPatch[],
): Promise<void> {
	// One turn's spawn and status events land in one write.
	await new Promise((resolve) => setImmediate(resolve));

	while (pending.length > 0) {
		const batch = pending.splice(0);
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
	patchQueues.delete(sessionId);
}

/** Queue a patch to a session's entry; resolves once it was written, or failed. */
export function patchCurrentRun(
	{ sessionId }: RunSession,
	patch: RunPatch,
): Promise<void> {
	let queue = patchQueues.get(sessionId);
	if (!queue) {
		const pending: PendingPatch[] = [];
		queue = { pending, drained: drain(sessionId, pending) };
		patchQueues.set(sessionId, queue);
	}
	const { pending } = queue;
	return new Promise((resolve) => pending.push({ patch, resolve }));
}

/** Wait for observational writes before ending the session. Claims remain immediate. */
export async function flushRunPatches(run: RunSession): Promise<void> {
	await patchQueues.get(run.sessionId)?.drained;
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
	await patchCurrentRun(run, {
		apps: [{ name, pid, attached: attached || undefined }],
	});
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
			const milestone = {
				app: name,
				pid,
				text,
				at,
				failed: failed || undefined,
			};
			void patchCurrentRun(run, { milestones: [milestone] });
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
					void patchCurrentRun(run, { apps: [{ name, status: "ready" }] });
				},
				// Before the old process is retired, so the new one's readiness can
				// only come after; `buncargo restart` waits for this.
				restarting: () => {
					void patchCurrentRun(run, { restarting: [name] });
				},
				down: () => {
					const status = life.end?.verdict ?? "stopped";
					// Crashed or killed, rather than stopped: `status` says so.
					const exit = life.end?.unasked ? { exit: life.end.detail } : {};
					void patchCurrentRun(run, { apps: [{ name, status, ...exit }] });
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
		OpenUrlSource &
		Pick<RunSource, "publicUrls" | "exportedEnv">,
	names: readonly string[],
): Promise<void> {
	const apps = names.flatMap((name) => {
		const publicUrl = env.publicUrls[name];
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
		...runExports(env),
		...runDetails(env),
	});
}

/**
 * Adopt the captures and public URLs (captured and tunnel ones alike) of this
 * checkout's live runs, for a command in another process (`env`, `generate`,
 * `wait`) that should see what `dev` recorded. The newest run wins.
 */
export function adoptLiveCaptures(
	env: Pick<AnyDevEnvironment, "root" | "captured" | "setPublicUrls">,
	liveRuns: readonly RunEntry[],
): void {
	const byCheckout = groupRunsByCheckout(liveRuns, canonicalCheckoutPath);
	const runs = byCheckout.get(canonicalCheckoutPath(env.root)) ?? [];
	const publicUrls: Record<string, string> = {};
	for (const run of runs) {
		Object.assign(env.captured, run.captures);
		for (const { name, publicUrl } of run.apps) {
			if (publicUrl) publicUrls[name] = publicUrl;
		}
	}
	env.setPublicUrls(publicUrls);
}
