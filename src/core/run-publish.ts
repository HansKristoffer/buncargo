import { getErrorMessage, typedSwitch } from "hanzio";
import { serviceContainerName } from "../container-runtime/container-name";
import type { AnyDevEnvironment, ResolvedApp } from "../types";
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
import { serviceTablePlusUrl } from "./service-identity";
import { defaultServiceProtocol } from "./service-presets";
import { formatWarn } from "./style";
import { DETACHED_IDLE_LIMIT_MS } from "./watchdog-constants";

/**
 * Publishing a run and its apps into the run registry, over the claim
 * `run-claim.ts` published before the containers existed. Every failure here is
 * only a warning: a run whose status file could not be written still works.
 */

/** The part of an environment a run entry is built from. */
export type RunSource = Pick<
	AnyDevEnvironment,
	| "sessionId"
	| "containerRuntime"
	| "containerRuntimeBinary"
	| "projectPrefix"
	| "projectName"
	| "root"
	| "isWorktree"
	| "portMode"
	| "ports"
	| "urls"
	| "loopbackUrls"
	| "publicUrls"
	| "services"
	| "integrations"
	| "workspaceId"
	| "details"
	| "hosts"
	| "resolvePrimaryApp"
>;

/** Reads the non-secret env (`exportEnv`, integrations) a run publishes for linked checkouts. */
type ReadExports = () => Record<string, string>;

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

/** A run's exported env as an entry or patch carries it; best-effort like details. */
export function runExports(read: ReadExports): {
	exports?: Record<string, string>;
} {
	try {
		const exports = read();
		return Object.keys(exports).length > 0 ? { exports } : {};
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

	return (name: string) => ({
		port: env.ports[name],
		url: env.urls[name],
		loopbackUrl: env.loopbackUrls[name],
		publicUrl: env.publicUrls[name],
		hostname: hostnames.get(name),
	});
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
			const tablePlusUrl = serviceTablePlusUrl({
				name,
				service,
				port: endpoint.port,
				projectName: env.projectName,
			});
			return {
				name,
				kind: service.kind === "job" ? "job" : undefined,
				preset: service.preset,
				protocol:
					service.port === undefined
						? defaultServiceProtocol(service.preset)
						: service.exposeProtocol,
				stack: service.kind === "external" ? service.stack : undefined,
				container:
					service.kind === "external"
						? undefined
						: {
								runtime: env.containerRuntime,
								binary: env.containerRuntimeBinary,
								service: service.serviceName,
								name: serviceContainerName(
									env.containerRuntime,
									env.projectName,
									service,
								),
							},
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
	suffix?: string;
	profile?: string;
	exportedEnv: ReadExports;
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

/** Write this run into the registry. */
export async function publishCurrentRun(
	env: RunSource,
	input: PublishRunInput,
): Promise<void> {
	const reused = new Set(input.reusedNames);
	const tasks = Object.entries(input.tasks ?? {}).map(([name, task]) => ({
		name,
		description: task.description || undefined,
	}));

	// Building the entry reads URLs and Git state, which can throw like the write.
	try {
		const entry = await buildRunEntryAsync({
			sessionId: env.sessionId,
			projectPrefix: env.projectPrefix,
			projectName: env.projectName,
			suffix: input.suffix,
			profile: input.profile,
			root: env.root,
			isWorktree: env.isWorktree,
		});
		await describeRun({
			...entry,
			branch: readGitBranch(env.root),
			...detachedFields(env.hosts),
			primaryApp: env.resolvePrimaryApp(Object.keys(input.apps)),
			hosts: env.hosts
				? { active: env.hosts.active, tld: env.hosts.tld }
				: null,
			seedPlanned: input.seedPlanned || undefined,
			apps: appEntries(env, {
				apps: input.apps,
				attached: input.attached,
				statusFor: (name) => (reused.has(name) ? "reused" : "starting"),
			}),
			services: serviceEntries(env, input.serviceNames),
			...runExports(input.exportedEnv),
			...runDetails(env),
			tasks: tasks.length > 0 ? tasks : undefined,
		});
	} catch (error) {
		reportFailure("write", error);
	}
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
 * Record a spawned app's pid; the write adds its birth identity, without which
 * `stop` refuses to signal it.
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

/** What the spawner reports, queued onto the run's app rows; starting servers never awaits a write. */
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

/** Record each app's public URL and what "open" now means for it, once tunnels have opened. */
export async function recordAppUrls(
	env: RunSession & OpenUrlSource & Pick<RunSource, "publicUrls">,
	names: readonly string[],
	exportedEnv: ReadExports,
): Promise<void> {
	const apps = names.flatMap((name) => {
		const publicUrl = env.publicUrls[name];
		if (!publicUrl) return [];

		return [{ name, publicUrl, openUrl: environmentOpenUrl(env, name) }];
	});

	if (apps.length > 0) {
		await patchCurrentRun(env, { apps, ...runExports(exportedEnv) });
	}
}

/**
 * Record a captured value: in `captures`, and as the app's `publicUrl` when it
 * is one. A `secret` capture is not recorded at all.
 */
export async function recordRunCapture(
	env: RunSession & Pick<AnyDevEnvironment, "apps" | "details">,
	app: string,
	captured: CapturedValue,
	exportedEnv: ReadExports,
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
		...runExports(exportedEnv),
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
