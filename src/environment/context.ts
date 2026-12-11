import { extname } from "node:path";
import { pick } from "hanzio";
import type { ContainerRuntimeAdapter } from "../container-runtime";
import {
	assertServiceCapabilities,
	resolveContainerRuntime,
	resolveContainerRuntimeBinary,
} from "../container-runtime";
import {
	namedHostsRuntime,
	namedUrls,
	resolveCheckoutView,
} from "../core/checkout-view";
import type { EgressGuardProxy } from "../core/egress-guard";
import type { EnvInput } from "../core/env-input";
import { tailscaleBlockPorts } from "../core/hosts/tailscale-serve";
import { resolveLiveLinksSync } from "../core/links";
import { resolveProjectNode } from "../core/node-installs";
import {
	markOffsetClaimsReclaimed,
	offsetClaimKey,
	readAllOffsetClaims,
} from "../core/offset-claims";
import {
	allocatedExtraPorts,
	allocatePortBlock,
	slabSlotMap,
} from "../core/port-allocation";
import { PortBlockExhaustedError } from "../core/port-exhaustion";
import {
	computeLoopbackUrls,
	computeUrls,
	findMonorepoRoot,
	type PortMap,
	type UrlMap,
} from "../core/ports";
import {
	createPortOwnerSnapshot,
	createPortOwnerSnapshotAsync,
	type PortOwner,
	type PortOwnerSnapshot,
	probePortBind,
	withBindProbe,
} from "../core/process";
import { readAllRuns } from "../core/run-registry";
import {
	hostsMode,
	isCI,
	portOffsetOverride,
	urlHostOverride,
} from "../core/runtime-flags";
import { projectStateFilePath } from "../core/state-paths";
import type { PublicTunnel } from "../core/tunnel";
import { workspaceId } from "../core/workspace-identity";
import {
	type AssignedPortTarget,
	assignedPortTargets,
	buildComposeModel,
	type ComposeDocument,
	getGeneratedComposePath,
	writeGeneratedComposeFile,
} from "../docker-compose";
import { planStart, type StartPlan } from "../planning";
import type {
	AppConfig,
	DevEnvironmentTunnelLog,
	EnvironmentLogSelection,
	HostsRuntime,
	LinkInspection,
	NamedHostsActivation,
	PortAllocationMode,
	PortOffsetProvenance,
	ProjectNode,
	ResolvedApp,
	ResolvedDevConfig,
	ResolvedLink,
	ResolvedService,
	ServiceConfig,
	SuffixedEnvironmentOptions,
} from "../types";
import { logEnvironmentInfo } from "./logging";
import { allocateReclaiming } from "./port-reclaim";
import { type StatusOutput, TERMINAL_OUTPUT } from "./status-output";

/**
 * A config's services and apps with their keys unknown. The modules here read
 * the config this way; `createDevEnvironment` applies the typed view once.
 */
export type AnyServices = Record<string, ServiceConfig>;
export type AnyApps = Record<string, AppConfig>;

/** The apps and services a run selected, `requiredApps` and dependencies expanded. */
export interface StartSelection {
	readonly appNames: readonly string[];
	readonly requiredServiceKeys: readonly string[];
}

/**
 * Everything a dev environment derives from its config once, up front: identity,
 * ports, URLs and the mutable url/public-url state the CLI flips at runtime.
 *
 * The sibling modules (`env-vars`, `lifecycle`, `servers`, `run-claim`) take
 * this as their only shared state, so `createDevEnvironment` stays a composer.
 */
export interface DevEnvContext {
	getStartPlan(
		onlyApps?: string[],
		onlyServices?: readonly string[],
	): StartPlan;
	prepareStart(onlyApps?: string[], onlyServices?: readonly string[]): void;
	/** The full selection's allocation as a run would make it, claiming and writing nothing. */
	planPortOffset(getOwner: (port: number) => PortOwner | null): {
		offset: number;
		provenance: PortOffsetProvenance;
	};
	prepareStartAsync(
		onlyApps?: string[],
		onlyServices?: readonly string[],
		signal?: AbortSignal,
	): Promise<void>;
	/**
	 * Read this environment's offset claim before its teardown, if it is
	 * throwaway: suffixed, or running in CI. A developer's dev checkout keeps
	 * its block while stopped. The returned function drops the claim after
	 * the teardown, unless another run of this environment used the block
	 * since it was read.
	 */
	captureThrowawayClaim(): () => Promise<void>;
	readonly hasSelectedServices: boolean;
	/** Service keys the current selection starts, for the run claim. */
	readonly selectedServiceKeys: readonly string[];
	/**
	 * The expanded selection `prepareStart` last allocated for, which hooks
	 * are told about; undefined before any preparation.
	 */
	readonly selection: StartSelection | undefined;
	/**
	 * Effective active apps for integration hooks and env builders: the
	 * profile's active apps unioned with any explicitly selected `selection.appNames`.
	 */
	readonly activeApps: ReadonlySet<string> | undefined;
	readonly ownedServerPids: Record<string, number>;
	/** Values apps printed (`captures`), shared by hooks, env and generated files. */
	readonly captured: Record<string, string>;
	readonly inputEnv: EnvInput;
	/** `buncargo env set` values, applied on top of every computed environment. */
	readonly envOverrides: Readonly<Record<string, string>>;
	readonly config: ResolvedDevConfig;
	readonly root: string;
	readonly projectName: string;
	readonly projectSuffix: string | undefined;
	readonly worktree: boolean;
	readonly localIp: string;
	/** `node: "project"` resolved once, on first read; undefined when the setting is off. */
	readonly projectNode: ProjectNode | undefined;
	readonly services: Record<string, ResolvedService>;
	readonly apps: Record<string, ResolvedApp>;
	readonly ports: PortMap;
	readonly urls: UrlMap;
	/**
	 * The `http://localhost:<port>` form, immune to the named-host rewrite that
	 * `setNamedHostsActive` applies to `urls` in place.
	 */
	readonly loopbackUrls: UrlMap;
	/** Mutated in place so consumers holding the object see tunnel updates. */
	readonly publicUrls: UrlMap;
	/** Live linked checkouts declared under `config.links`, resolved on read. */
	readonly links: Readonly<Record<string, ResolvedLink | undefined>>;
	/** Full link inspection for configured `links` (sync). */
	inspectLinks(): readonly LinkInspection[];
	readonly workspaceId: string;
	readonly portOffset: number;
	readonly portMode: PortAllocationMode;
	readonly portOffsetProvenance: PortOffsetProvenance;
	readonly composeFile: string;
	/** The backend that runs the services, resolved once from flag/env/config. */
	readonly runtime: ContainerRuntimeAdapter;
	/** The binary it was resolved to, for callers that rebuild the adapter. */
	readonly runtimeBinary: string | undefined;
	readonly hosts: HostsRuntime | null;
	/**
	 * The selected services' port keys that publish on runtime-assigned host
	 * ports (`withSuffix(…, { ports: "assigned" })` on a runtime that can),
	 * for `ensureServicesRunning` to read back.
	 */
	assignedPortTargets(
		serviceKeys: readonly string[],
	): Record<string, AssignedPortTarget>;
	/**
	 * Take the host ports read back after `up` into `ports`, `urls` and every
	 * environment built from them, and keep them over later allocations.
	 */
	adoptAssignedPorts(hostPorts: Readonly<Record<string, number>>): void;
	/**
	 * Adopt live ports from an active run in `~/.buncargo/runs.json` for
	 * command invocations (`run`, `exec`, `env`, `generate`). Updates ports and
	 * URLs, and upgrades an `"unallocated"` preview to `"claim"` with any
	 * consistent offset implied by the live ports.
	 */
	adoptLivePorts(livePorts: Readonly<Record<string, number>>): void;
	ensureComposeFile(): string;
	/**
	 * The same service model the compose file is rendered from.
	 *
	 * Backends that have no compose equivalent walk this instead of the file,
	 * so both views of a stack come from one build.
	 */
	composeModel(): ComposeDocument;
	setNamedHostsActive(active: boolean, extras?: NamedHostsActivation): void;
	/** Absent entries are skipped: only exposed targets that came up have a URL. */
	setPublicUrls(urls: Readonly<Record<string, string | undefined>>): void;
	clearPublicUrls(): void;
	onSecretsWait?: (ms: number) => void;
	/** Active egress-guard proxy URL while servers are running, else undefined. */
	readonly egressProxyUrl: string | undefined;
	/** The active egress-guard proxy itself, for hosts learned per process (`allowHostsOf`). */
	readonly egressProxy: EgressGuardProxy | undefined;
	/** Register (or replace) the active egress-guard proxy owned by this run. */
	setEgressProxy(proxy: EgressGuardProxy | undefined): Promise<void>;
	/** Stop any active egress-guard proxy owned by this run. */
	closeEgressProxy(): Promise<void>;
	/** Where the lifecycle reports its progress; see {@link StatusOutput}. */
	output: StatusOutput;
	logInfo(
		label?: string,
		tunnels?: PublicTunnel[],
		selection?: EnvironmentLogSelection,
	): void;
}

/**
 * A suffixed environment's compose file beside the configured one: the
 * suffix before the extension. A shared file would let `ci` overwrite the dev
 * stack's model, and fail where it is written only when missing.
 */
function suffixedComposeFile(
	root: string,
	generatedFile: string | undefined,
	suffix: string,
): string {
	const label = suffix.replace(/[^A-Za-z0-9-]/g, "-");
	if (generatedFile === undefined) {
		return projectStateFilePath(root, `docker-compose.${label}.generated.yml`);
	}

	const extension = extname(generatedFile);
	const stem = generatedFile.slice(0, generatedFile.length - extension.length);
	return `${stem}.${label}${extension}`;
}

/** Sentinel thrown by the fast bind-probe snapshot when a port is busy and needs full inspection. */
class NeedsFullPortSnapshotError extends Error {}

/** The key a selection is compared by: the same apps and services, in the same order. */
function selectionKey(plan: StartPlan) {
	return JSON.stringify([plan.appNames, plan.requiredServiceKeys]);
}

export function createDevEnvContext(
	config: ResolvedDevConfig,
	options: {
		suffix?: string;
		containerRuntime?: string;
		root?: string;
	} & SuffixedEnvironmentOptions = {},
): DevEnvContext {
	const root = options.root ?? findMonorepoRoot();
	const suffix = options.suffix;
	// The checkout view `getEnvVar` answers from, made this environment's own:
	// its maps are new objects, which allocation updates in place.
	const view = resolveCheckoutView(config, root, { suffix });
	const { worktree, worktreeSuffix, projectSuffix, projectName, localIp } =
		view;
	const { inputEnv, envOverrides, services, apps } = view;
	// A suffixed environment (`withSuffix`, `buncargo ci`) is a second stack in
	// the same checkout: it gets its own compose file and never persists its
	// ports, or it would overwrite the ones the checkout's own `dev` run and
	// every `exec`/`env` read.
	const docker = suffix
		? {
				...config.docker,
				generatedFile: suffixedComposeFile(
					root,
					config.docker?.generatedFile,
					suffix,
				),
			}
		: config.docker;
	const composeFile = getGeneratedComposePath(root, docker).composeFileArg;
	const runtimeSelection = {
		flag: options.containerRuntime,
		docker: config.docker,
	};
	let resolvedRuntime: ContainerRuntimeAdapter | undefined;
	const runtime = () => {
		resolvedRuntime ??= resolveContainerRuntime(runtimeSelection);
		return resolvedRuntime;
	};
	let hasSelectedServices = false;
	let selectedServiceKeys: readonly string[] = [];
	let startSelection: StartSelection | undefined;
	let preparedSelection: string | undefined;
	let activeEgressProxy: EgressGuardProxy | undefined;
	let projectNode: ProjectNode | undefined;

	/**
	 * A suffixed environment, or any in CI, gives its port block back when it
	 * ends; a developer's dev checkout keeps its block while stopped.
	 */
	const throwaway = () => suffix !== undefined || isCI();
	let portPlan = view.portPlan;
	const portMap = portPlan.ports;
	const { ports, plainUrls, loopbackUrls } = view;
	const hostsPlan = view.hostPlan;
	const hosts = namedHostsRuntime(
		config.options?.hosts,
		hostsPlan,
		undefined,
		view.hostWarnings,
	);
	const urls: UrlMap = { ...plainUrls };
	const publicUrls: UrlMap = {};
	// Loopback: the plan's hostnames being served, when only some are.
	let servedHostnames: ReadonlySet<string> | undefined;

	function refreshUrls() {
		Object.assign(urls, namedUrls(plainUrls, hosts, servedHostnames));
	}

	// Host ports the runtime picked, which outlive a later allocation.
	const assignedHostPorts: Record<string, number> = {};
	let model: ComposeDocument | undefined;
	const buildModel = () =>
		buildComposeModel(
			services,
			config.docker,
			{ projectName, root, worktree: worktreeSuffix },
			runtime().name,
			{
				data: options.data,
				// A runtime that cannot pick one keeps the claimed block.
				ports:
					options.ports === "assigned" &&
					runtime().capabilities.assignedHostPorts
						? "assigned"
						: "claimed",
			},
		);

	function clearPublicUrls() {
		for (const key of Object.keys(publicUrls)) {
			delete publicUrls[key];
		}
	}

	function composeModel(): ComposeDocument {
		model ??= buildModel();
		return model;
	}

	/** Point the URLs, and the named hosts' targets, at `portMap`. */
	function refreshPorts() {
		Object.assign(
			plainUrls,
			computeUrls(services, apps, portMap, localIp, urlHostOverride()),
		);
		Object.assign(loopbackUrls, computeLoopbackUrls(services, apps, portMap));
		for (const host of hostsPlan) {
			host.targetPort = portMap[host.name] ?? host.targetPort;
		}
		refreshUrls();
	}

	let cachedPlan: { selection: string; plan: StartPlan } | undefined;
	function getStartPlan(
		onlyApps?: string[],
		onlyServices?: readonly string[],
	): StartPlan {
		const selection = JSON.stringify([onlyApps ?? null, onlyServices ?? null]);
		if (cachedPlan?.selection !== selection) {
			cachedPlan = {
				selection,
				plan: planStart(apps, services, { onlyApps, onlyServices }),
			};
		}

		return cachedPlan.plan;
	}

	/** What every allocation of a plan passes; callers add what it writes and how it probes. */
	function allocationInput(
		plan: StartPlan,
		selectedRuntime: ContainerRuntimeAdapter | undefined,
	) {
		return {
			projectPrefix: config.projectPrefix,
			projectName,
			root,
			services,
			apps,
			suffix,
			worktreeName: worktreeSuffix,
			worktreeIsolation: config.options?.worktreeIsolation,
			portMode: config.options?.portMode,
			runtime: selectedRuntime,
			probeNames: selectedRuntime ? undefined : plan.appNames,
			companionPorts: tailscaleBlockPorts({
				mode: hostsMode(),
				hosts: Boolean(config.options?.hosts),
				appNames: Object.keys(apps),
			}),
		};
	}

	function prepareStart(
		onlyApps?: string[],
		onlyServices?: readonly string[],
		suppliedSnapshot?: PortOwnerSnapshot,
		alreadyBindProbed = false,
	) {
		const plan = getStartPlan(onlyApps, onlyServices);
		const selection = selectionKey(plan);

		// The CLI prepares before touching hosts; lifecycle.start reaches this
		// again. Reuse that allocation rather than probing the same run twice.
		if (selection === preparedSelection) {
			return;
		}

		const withServices = plan.requiredServiceKeys.length > 0;
		const selectedRuntime = withServices ? runtime() : undefined;

		if (selectedRuntime) {
			const selectedServices = pick(services, plan.requiredServiceKeys);
			assertServiceCapabilities(selectedRuntime, selectedServices);
		}

		// App-only selection still checks host processes, without asking any runtime.
		const snapshot =
			suppliedSnapshot ??
			(withServices
				? undefined
				: createPortOwnerSnapshot({ containers: new Map() }));
		const getOwner = snapshot
			? alreadyBindProbed
				? (port: number) => snapshot.owner(port)
				: withBindProbe((port) => snapshot.owner(port))
			: undefined;
		portPlan = allocatePortBlock({
			...allocationInput(plan, selectedRuntime),
			// Every environment claims its offset, so parallel suffixed runs
			// (CI jobs on one machine) never share one.
			claim: true,
			throwaway: throwaway(),
			// The bind probe here too: this is the allocation every dev run
			// makes, and a snapshot only knows what `lsof` lets this user see.
			getOwner,
		});

		// Keep object identity: env callbacks may already hold these maps.
		Object.assign(portMap, portPlan.ports, assignedHostPorts);
		refreshPorts();

		// Published only with its block: an allocation that threw (the range
		// is full) selected nothing that a caller could read as allocated.
		hasSelectedServices = withServices;
		selectedServiceKeys = plan.requiredServiceKeys;
		startSelection = {
			appNames: plan.appNames,
			requiredServiceKeys: plan.requiredServiceKeys,
		};
		preparedSelection = selection;
	}

	return {
		get projectNode() {
			if (config.node !== "project") return undefined;
			projectNode ??= resolveProjectNode(root, process.env, process.platform);
			return projectNode;
		},
		ownedServerPids: {},
		captured: {},
		inputEnv,
		envOverrides,
		get hasSelectedServices() {
			return hasSelectedServices;
		},
		get selectedServiceKeys() {
			return selectedServiceKeys;
		},
		get selection() {
			return startSelection;
		},
		get activeApps() {
			if (config.activeApps === undefined) return undefined;
			if (!startSelection || startSelection.appNames.length === 0) {
				return config.activeApps;
			}
			const missing = startSelection.appNames.some(
				(app) => !config.activeApps?.has(app),
			);
			if (!missing) return config.activeApps;
			const next = new Set(config.activeApps);
			for (const app of startSelection.appNames) next.add(app);
			return next;
		},
		getStartPlan,
		prepareStart,
		planPortOffset(getOwner) {
			const plan = getStartPlan();
			const selectedRuntime =
				plan.requiredServiceKeys.length > 0 ? runtime() : undefined;
			const { offset, provenance } = allocatePortBlock({
				...allocationInput(plan, selectedRuntime),
				getOwner,
				claim: false,
			});
			return { offset, provenance };
		},
		captureThrowawayClaim() {
			if (!throwaway()) return async () => {};

			const key = offsetClaimKey(root, suffix);
			// Read before the teardown: another run of this environment that
			// allocates during it rewrites the claim, and a read after would
			// take that run's claim for this one's.
			const read = readAllOffsetClaims()[key];
			return async () => {
				// Another run of this environment on record may still use the
				// block, and one that starts after this check claims it again:
				// released only if no run has used it since it was read.
				const runs = await readAllRuns();
				const usedSinceRead = runs.some(
					(run) => run.projectName === projectName && run.root === root,
				);
				if (usedSinceRead) return;

				// The block goes; the claim stays, naming the project its
				// volumes belong to.
				if (read !== undefined) {
					await markOffsetClaimsReclaimed(
						{ [key]: read },
						new Date().toISOString(),
					);
				}

				// A later start() on this environment allocates and claims again,
				// and nothing (Prisma's `allocate`) reads the released block as its
				// own.
				preparedSelection = undefined;
				startSelection = undefined;
			};
		},
		async prepareStartAsync(onlyApps, onlyServices, signal) {
			signal?.throwIfAborted();
			const plan = getStartPlan(onlyApps, onlyServices);
			if (selectionKey(plan) === preparedSelection) return;

			const selectedRuntime =
				plan.requiredServiceKeys.length > 0 ? runtime() : undefined;
			if (selectedRuntime) {
				assertServiceCapabilities(
					selectedRuntime,
					pick(services, plan.requiredServiceKeys),
				);
			}

			if (portOffsetOverride() !== undefined) {
				const noopSnapshot: PortOwnerSnapshot = {
					owner: () => null,
					isBusy: () => false,
				};
				await allocateReclaiming(
					() => prepareStart(onlyApps, onlyServices, noopSnapshot, true),
					signal,
				);
				return;
			}

			// Fast path: locally bind-probe this checkout's candidate block first
			// (~1 ms). When every port binds cleanly and no other checkout holds
			// the block in offsets.json, we avoid `docker ps` and `/proc`/`lsof`.
			// Skip when a custom Docker binary or remote DOCKER_HOST is configured
			// because container port publishers may not bind sockets on this host.
			const dockerHost = process.env.DOCKER_HOST;
			const remoteDockerHost =
				dockerHost !== undefined &&
				dockerHost.length > 0 &&
				!dockerHost.startsWith("unix://");
			const canTrustLocalBindProbe =
				selectedRuntime === undefined ||
				(selectedRuntime.capabilities.hostPortProbe &&
					config.docker?.binary === undefined &&
					!remoteDockerHost);
			const scopedApps = selectedRuntime ? apps : pick(apps, plan.appNames);
			const candidatePorts = canTrustLocalBindProbe
				? [
						...(selectedRuntime
							? Object.values(portPlan.ports)
							: plan.appNames.flatMap((name) => {
									const port = portPlan.ports[name];
									return port === undefined ? [] : [port];
								})),
						...allocatedExtraPorts(
							scopedApps,
							portPlan.ports,
							portPlan.portMode,
						),
					]
				: [];
			const allCandidatesFree =
				canTrustLocalBindProbe &&
				candidatePorts.every((port) => probePortBind(port) === "free");
			if (allCandidatesFree) {
				const probedFree = new Set(candidatePorts);
				const fastSnapshot: PortOwnerSnapshot = {
					owner(port) {
						if (probedFree.has(port)) return null;
						if (probePortBind(port) === "free") {
							probedFree.add(port);
							return null;
						}
						throw new NeedsFullPortSnapshotError();
					},
					isBusy: () => false,
				};
				try {
					prepareStart(onlyApps, onlyServices, fastSnapshot, true);
					return;
				} catch (error) {
					if (
						!(error instanceof NeedsFullPortSnapshotError) &&
						!(error instanceof PortBlockExhaustedError)
					) {
						throw error;
					}
				}
			}

			// Fallback: leave `ports` unset so climbing past `HASHED_OFFSET_MAX`
			// still sees host listeners, pre-batching cwds for this block only.
			const snapshot = await createPortOwnerSnapshotAsync({
				runtime: selectedRuntime,
				cwdPorts: Object.values(portPlan.ports),
				skipContainers: !selectedRuntime,
				signal,
			});
			signal?.throwIfAborted();

			// The synchronous `prepareStart` does not reclaim: telling an idle
			// checkout from a running one needs the registry's liveness and a
			// container listing, so it throws the exhaustion with the holders.
			await allocateReclaiming(
				() => prepareStart(onlyApps, onlyServices, snapshot),
				signal,
			);
		},
		config,
		root,
		projectName,
		projectSuffix,
		worktree,
		localIp,
		services,
		apps,
		ports,
		urls,
		loopbackUrls,
		publicUrls,
		get links() {
			return resolveLiveLinksSync(root, config.links).links;
		},
		inspectLinks() {
			return resolveLiveLinksSync(root, config.links).inspections;
		},
		workspaceId: workspaceId(root),
		get portOffset() {
			return portPlan.offset;
		},
		get portMode() {
			return portPlan.portMode;
		},
		get portOffsetProvenance() {
			return portPlan.provenance;
		},
		composeFile,
		get runtime() {
			return runtime();
		},
		get runtimeBinary() {
			return resolveContainerRuntimeBinary(runtimeSelection);
		},
		hosts,
		get egressProxyUrl() {
			return activeEgressProxy?.url;
		},
		get egressProxy() {
			return activeEgressProxy;
		},
		async setEgressProxy(proxy) {
			const previous = activeEgressProxy;
			activeEgressProxy = proxy;
			if (previous && previous !== proxy) {
				await previous.close();
			}
		},
		async closeEgressProxy() {
			const current = activeEgressProxy;
			activeEgressProxy = undefined;
			if (current) await current.close();
		},
		output: TERMINAL_OUTPUT,

		assignedPortTargets(serviceKeys) {
			return assignedPortTargets(pick(services, serviceKeys), composeModel());
		},

		adoptAssignedPorts(hostPorts) {
			Object.assign(assignedHostPorts, hostPorts);
			Object.assign(portMap, hostPorts);
			refreshPorts();
		},

		adoptLivePorts(livePorts) {
			if (Object.keys(livePorts).length === 0) return;
			Object.assign(portMap, livePorts);

			// Derive the live run's port offset (or slab base port) when every
			// adopted port agrees on one non-negative shift.
			const offsets = new Set<number>();
			if (portPlan.portMode === "slab") {
				const { slots } = slabSlotMap(services, apps);
				for (const [key, port] of Object.entries(livePorts)) {
					const slot = slots[key];
					if (slot !== undefined && port >= slot) {
						offsets.add(port - slot);
					}
				}
			} else {
				for (const [key, port] of Object.entries(livePorts)) {
					const base = apps[key]?.port ?? services[key]?.port;
					if (base !== undefined && port >= base) {
						offsets.add(port - base);
					}
				}
			}
			const derivedOffset = offsets.size === 1 ? [...offsets][0] : undefined;
			if (
				portPlan.provenance === "unallocated" ||
				(derivedOffset !== undefined && derivedOffset !== portPlan.offset)
			) {
				portPlan = {
					...portPlan,
					offset: derivedOffset ?? portPlan.offset,
					provenance:
						portPlan.provenance === "unallocated"
							? "claim"
							: portPlan.provenance,
				};
			}

			refreshPorts();
		},

		ensureComposeFile() {
			model = buildModel();
			return writeGeneratedComposeFile(
				root,
				services,
				docker,
				{ projectName, root, worktree: worktreeSuffix },
				runtime().name,
				model,
			);
		},

		composeModel,

		setNamedHostsActive(active, extras = {}) {
			if (!hosts) {
				return;
			}
			hosts.active = active;
			hosts.caPath = extras.caPath;
			hosts.tailscaleUrls = active ? (extras.tailscaleUrls ?? {}) : {};
			servedHostnames =
				active && extras.hostnames ? new Set(extras.hostnames) : undefined;
			refreshUrls();
		},

		setPublicUrls(next) {
			clearPublicUrls();

			for (const [key, value] of Object.entries(next)) {
				if (value !== undefined) {
					publicUrls[key] = value;
				}
			}
		},

		clearPublicUrls,

		logInfo(
			label = "Dev Environment",
			tunnels?: PublicTunnel[],
			selection?: EnvironmentLogSelection,
		) {
			const tunnelRows: DevEnvironmentTunnelLog[] | undefined = tunnels?.map(
				({ kind, name, localUrl, publicUrl }) => ({
					kind,
					name,
					localUrl,
					publicUrl,
				}),
			);
			logEnvironmentInfo({
				label,
				projectPrefix: config.projectPrefix,
				projectName,
				worktreeSuffix,
				services: selection
					? Object.fromEntries(
							Object.entries(services).filter(([name]) =>
								selection.requiredServiceKeys.includes(name),
							),
						)
					: services,
				apps: selection
					? Object.fromEntries(
							Object.entries(apps).filter(([name]) =>
								selection.appNames.includes(name),
							),
						)
					: apps,
				ports: portMap,
				urls,
				localIp,
				portOffset: portPlan.offset,
				tunnels: tunnelRows,
				links: resolveLiveLinksSync(root, config.links).inspections,
				hintFor: (name) => {
					const app = apps[name];
					if (!app) return undefined;
					for (const integration of config.integrations ?? []) {
						const hint = integration.bannerHint?.({
							name,
							config: app,
							port: portMap[name],
							root,
							workspaceId: workspaceId(root),
						});
						if (hint) return hint;
					}
					return undefined;
				},
			});
		},
	};
}
