import { join } from "node:path";
import { anySignal, recordFromKeys } from "hanzio";
import { secretCaptureEnvKeys } from "../core/captured-values";
import {
	envOverlayContext,
	exportableSharedEnv,
	type SharedEnvExtras,
	sharedEnv,
} from "../core/checkout-view";
import { childProcessEnv, pathWithNodeFirst } from "../core/child-env";
import {
	buildNoProxyList,
	createBlockedEgressReporter,
	EGRESS_GUARD_ENV_KEYS,
	type EgressGuardProxy,
	egressGuardEnv,
	guardsApp,
	guardsTask,
	startEgressGuardProxy,
	supportsDisableWarning,
	withEnvProxyWarningOff,
} from "../core/egress-guard";
import { stringifyEnvValues } from "../core/env";
import { portableEnvFingerprint } from "../core/env-fingerprint";
import { applyEnvOverrides, warnShadowedSecrets } from "../core/env-overrides";
import { linkedPortsOf, pickExportedEnv } from "../core/links";
import {
	detectNodeVersion,
	knownNodeVersion,
	rememberNodeVersion,
} from "../core/node-installs";
import { allocatedExtraPorts } from "../core/port-allocation";
import { unallocatedPortsMessage } from "../core/port-exhaustion";
import { type ExecResult, execAsync } from "../core/process";
import { isCI, profileUrlHost } from "../core/runtime-flags";
import {
	describeSecretsError,
	loadScopeSecrets,
	resolveScopes,
	stopsTheRun,
	warnSecretsOnce,
} from "../core/secrets/index";
import { formatWarn } from "../core/style";
import type {
	EnvVarsBuilder,
	ExecOptions,
	HookContext,
	ResolvedApp,
	ResolvedLink,
	SecretsScopeInput,
	TaskConfig,
} from "../types";
import type {
	AnyApps,
	AnyServices,
	DevEnvContext,
	StartSelection,
} from "./context";

/** {@link ExecOptions}, plus where a verbose command's lines go. */
type CommandOptions = ExecOptions & { onOutputLine?: (line: string) => void };

/** Active selection passed to `exportedEnv` so integrations only publish live endpoints. */
interface ExportedEnvSelection {
	readonly apps?: readonly string[];
	readonly services?: readonly string[];
	readonly production?: boolean;
}

export interface DevEnvVarsApi {
	buildEnvVars(
		production?: boolean,
		liveLinks?: Readonly<Record<string, ResolvedLink | undefined>>,
	): Record<string, string>;
	buildAppEnvVars(
		appName: string,
		production?: boolean,
		liveLinks?: Readonly<Record<string, ResolvedLink | undefined>>,
	): Record<string, string>;
	/**
	 * Side-effect-free app env for preflighting `secrets.required` before port
	 * allocation: includes shared env, `staticEnv`, `app.envVars` and overrides,
	 * skipping `integration.appEnv()` hooks.
	 */
	buildPreflightAppEnv(
		appName: string,
		production?: boolean,
	): Record<string, string>;
	buildAppEnvVarsMap(
		targetApps: Record<string, ResolvedApp>,
		production?: boolean,
	): Record<string, Record<string, string>>;
	buildEnvFingerprint(appName: string, production?: boolean): string;
	/** Non-secret shared env vars (`exportEnv`, integrations) for publishing to `runs.json`. */
	exportedEnv(selection?: ExportedEnvSelection): Record<string, string>;
	/** Without a selection, hooks see the prepared one (every name before preparation). */
	getHookContext(
		signal?: AbortSignal,
		selection?: StartSelection,
	): HookContext<AnyServices, AnyApps>;
	/**
	 * `production` builds the env a production start gives its processes.
	 * With `verbose`, `onOutputLine` takes each line instead of the terminal.
	 */
	exec(
		cmd: string | readonly string[],
		options?: CommandOptions,
		production?: boolean,
	): Promise<ExecResult>;
	/** `exec` for an integration stack's `down`, which reaches no port: allowed without a port block. */
	execTeardown(
		cmd: string | readonly string[],
		options?: ExecOptions,
	): Promise<ExecResult>;
	/**
	 * The secrets a command gets: `explicit`, else the app's scope, else the
	 * config-level one, minus every key the computed env already sets. A
	 * failed fetch warns once per scope and yields none, like an app's.
	 */
	resolveSecrets(
		explicit: SecretsScopeInput | false | undefined,
		options?: {
			app?: string;
			signal?: AbortSignal;
			computed?: Record<string, string>;
		},
	): Promise<Record<string, string>>;
	/**
	 * One run of `task`'s env: its app's (or the shared) env over its secrets,
	 * behind the run's egress proxy when the task is guarded and one is active.
	 */
	buildTaskEnv(
		task: TaskConfig,
		production: boolean,
		signal?: AbortSignal,
	): Promise<Record<string, string>>;
	/**
	 * An egress proxy of its own for one guarded `task` outside a run
	 * (`buncargo run`), its `allowHostsOf` hosts read from the task's env. The
	 * returned `env` points the task at it. `undefined` when the task is not
	 * guarded.
	 */
	startTaskEgressGuard(
		task: TaskConfig,
		signal?: AbortSignal,
	): Promise<
		{ env: Record<string, string>; close(): Promise<void> } | undefined
	>;
	/**
	 * Learn the version of the Node guarded processes run on, so their env
	 * can turn off the `NODE_USE_ENV_PROXY` warning: from `node: "project"`'s
	 * install, else one `node --version`. Before the guarded processes spawn.
	 */
	primeGuardedNodeVersion(): Promise<void>;
}

export function createEnvVarsApi(ctx: DevEnvContext): DevEnvVarsApi {
	const { config, services, apps, ports, urls, loopbackUrls, publicUrls } = ctx;

	function extras(
		production = false,
		liveLinks: Readonly<Record<string, ResolvedLink | undefined>> = ctx.links,
	): SharedEnvExtras {
		return {
			production,
			publicUrls: ctx.publicUrls,
			captured: ctx.captured,
			hosts: ctx.hosts,
			links: liveLinks,
		};
	}

	function buildEnvVars(
		production = false,
		liveLinks: Readonly<Record<string, ResolvedLink | undefined>> = ctx.links,
	): Record<string, string> {
		const vars = stringifyEnvValues(
			sharedEnv(ctx, extras(production, liveLinks)),
		);
		// `node: "project"`: every process the run starts finds that Node first,
		// ahead of any `PATH` the config's own env set.
		const nodeBin = ctx.projectNode?.install?.binDir;
		if (nodeBin) {
			const base = vars.PATH ?? childProcessEnv().PATH;
			vars.PATH = pathWithNodeFirst(base, nodeBin);
		}
		return vars;
	}

	function exportedEnv(
		selection?: ExportedEnvSelection,
	): Record<string, string> {
		const integrations = config.integrations ?? [];
		const hasIntegrationExports = integrations.some(
			(integration) => integration.exportEnv !== undefined,
		);
		const keys = config.exportEnv;
		const hasConfigExports = keys !== undefined && keys.length > 0;
		if (!hasIntegrationExports && !hasConfigExports) return {};

		const exported: Record<string, string> = {};
		if (hasIntegrationExports) {
			const effectiveSelection: StartSelection | undefined =
				selection?.apps !== undefined || selection?.services !== undefined
					? {
							appNames: selection.apps ?? ctx.selection?.appNames ?? [],
							requiredServiceKeys:
								selection.services ?? ctx.selection?.requiredServiceKeys ?? [],
						}
					: ctx.selection;
			const hookCtx = getHookContext(undefined, effectiveSelection);
			for (const integration of integrations) {
				const values = integration.exportEnv?.(hookCtx);
				if (values) Object.assign(exported, values);
			}
		}

		if (hasConfigExports) {
			const safeVars = stringifyEnvValues(
				exportableSharedEnv(ctx, extras(selection?.production ?? false)),
			);
			Object.assign(exported, pickExportedEnv(safeVars, keys));
		}

		for (const secretKey of secretCaptureEnvKeys(apps)) {
			delete exported[secretKey];
		}
		return exported;
	}

	/** What points a process at the egress proxy at `proxyUrl`, this checkout's hosts exempt. */
	function egressEnvFor(proxyUrl: string): Record<string, string> {
		const exempt = egressExemptHosts({
			localIp: ctx.localIp,
			tld: ctx.hosts?.tld,
			tailscaleUrls: ctx.hosts?.tailscaleUrls,
			urlHost: profileUrlHost(ctx.hosts?.requireLocalHttps),
		});
		return egressGuardEnv(proxyUrl, buildNoProxyList(exempt));
	}

	/** What points `appName` at the run's egress proxy, when the guard covers it and one is up. */
	function appEgressEnv(appName: string): Record<string, string> | undefined {
		const guarded =
			ctx.egressProxyUrl !== undefined &&
			config.egressGuard?.enabled === true &&
			guardsApp(config.egressGuard, appName);
		return guarded && ctx.egressProxyUrl
			? egressEnvFor(ctx.egressProxyUrl)
			: undefined;
	}

	function buildAppEnvVarsWithShared(
		appName: string,
		production: boolean,
		liveLinks: Readonly<Record<string, ResolvedLink | undefined>>,
		shared: Record<string, string>,
	): Record<string, string> {
		const envExtras = extras(production, liveLinks);
		const appConfig = apps[appName];

		// A resolved app's builder takes `never`: it was written for its own config's keys.
		const appEnvBuilder = appConfig?.envVars as
			EnvVarsBuilder<AnyServices, AnyApps> | undefined;
		const appPort = ports[appName];
		// Integrations sit beneath everything the app's config sets itself,
		// `staticEnv` and `envVars` alike: the user's values win.
		const egressEnv = appEgressEnv(appName);
		const integrationEnv: Record<string, string> = {};
		if (appConfig) {
			for (const integration of config.integrations ?? []) {
				Object.assign(
					integrationEnv,
					integration.appEnv?.({
						name: appName,
						config: appConfig,
						port: appPort,
						root: ctx.root,
						workspaceId: ctx.workspaceId,
						...(ctx.activeApps !== undefined
							? { activeApps: ctx.activeApps }
							: {}),
						...(egressEnv ? { egressEnv } : {}),
						...(shared.PATH ? { path: shared.PATH } : {}),
					}),
				);
			}
		}

		const processEnv: Record<string, string> = {
			...shared,
			ASTRO_DEV_BACKGROUND: "1",
			ASTRO_PREVIEW_BACKGROUND: "1",
			...integrationEnv,
			...egressEnv,
			...(appConfig?.staticEnv ? stringifyEnvValues(appConfig.staticEnv) : {}),
			// A worker listens on nothing.
			...(appConfig && appConfig.port === undefined
				? {}
				: { HOST: appConfig?.host ?? "0.0.0.0" }),
			// So a framework plugin can configure itself without the consumer
			// repeating which app it is. Nothing else tells the child process.
			BUNCARGO_APP_NAME: appName,
		};

		if (appPort !== undefined) {
			processEnv.PORT = String(appPort);
		}

		// The loopback daemon's; a Tailscale-served app has only its URL.
		const namedHost =
			ctx.hosts?.active && ctx.hosts.mode === "loopback"
				? ctx.hosts.plan.find(
						(host) => host.kind === "app" && host.name === appName,
					)
				: undefined;
		if (namedHost) {
			processEnv.BUNCARGO_APP_HOSTNAME = namedHost.hostname;
		}

		// Last writer wins: an app's own `envVars` may override PORT/HOST.
		Object.assign(
			processEnv,
			appEnvBuilder
				? stringifyEnvValues(
						appEnvBuilder(ports, urls, envOverlayContext(ctx, envExtras)),
					)
				: {},
		);

		// Above the app's own `envVars` too: an override is the checkout's last word.
		applyEnvOverrides(processEnv, ctx.envOverrides, ctx.inputEnv.declared);
		if (egressEnv) {
			// An integration's `PATH` puts shims of its own first (firebase's
			// `node`), which run the Node the shared `PATH` finds.
			const nodePath =
				integrationEnv.PATH !== undefined &&
				processEnv.PATH === integrationEnv.PATH
					? shared.PATH
					: processEnv.PATH;
			quietEnvProxyWarning(processEnv, nodePath);
		}
		return processEnv;
	}

	/**
	 * A guarded process's `NODE_OPTIONS`, whichever set it (the config, an
	 * override, the shell), with the warning `NODE_USE_ENV_PROXY` prints in
	 * every Node process (and every Turbopack worker) turned off. Only for a
	 * Node known to take the flag: one that does not refuses to start. Its
	 * version is known once {@link primeGuardedNodeVersion} ran; a `PATH` that
	 * finds another `node` gets nothing.
	 */
	function quietEnvProxyWarning(
		env: Record<string, string>,
		nodePath = env.PATH,
	): void {
		const inherited = childProcessEnv();
		const version = knownNodeVersion({ PATH: nodePath ?? inherited.PATH });
		if (!version || !supportsDisableWarning(version)) return;
		env.NODE_OPTIONS = withEnvProxyWarningOff(
			env.NODE_OPTIONS ?? inherited.NODE_OPTIONS,
		);
	}

	async function primeGuardedNodeVersion(): Promise<void> {
		// `node: "project"`: the chosen install's version, without asking it.
		const install = ctx.projectNode?.install;
		if (install) {
			rememberNodeVersion(join(install.binDir, "node"), install.version);
			return;
		}
		await detectNodeVersion({
			...childProcessEnv(),
			PATH: buildEnvVars().PATH,
		});
	}

	function buildAppEnvVars(
		appName: string,
		production = false,
		liveLinks: Readonly<Record<string, ResolvedLink | undefined>> = ctx.links,
	): Record<string, string> {
		return buildAppEnvVarsWithShared(
			appName,
			production,
			liveLinks,
			buildEnvVars(production, liveLinks),
		);
	}

	function buildPreflightAppEnv(
		appName: string,
		production = false,
	): Record<string, string> {
		const liveLinks = ctx.links;
		const shared = buildEnvVars(production, liveLinks);
		const appConfig = apps[appName];
		const appEnvBuilder = appConfig?.envVars as
			EnvVarsBuilder<AnyServices, AnyApps> | undefined;
		const processEnv: Record<string, string> = {
			...shared,
			...(appConfig?.staticEnv ? stringifyEnvValues(appConfig.staticEnv) : {}),
		};
		if (appEnvBuilder) {
			Object.assign(
				processEnv,
				stringifyEnvValues(
					appEnvBuilder(
						ports,
						urls,
						envOverlayContext(ctx, extras(production, liveLinks)),
					),
				),
			);
		}
		applyEnvOverrides(processEnv, ctx.envOverrides, ctx.inputEnv.declared);
		return processEnv;
	}

	function buildEnvFingerprint(appName: string, production = false): string {
		const liveLinks = ctx.links;
		const linkedNames = Object.values(liveLinks).flatMap((link) =>
			link ? [link.root, link.projectName] : [],
		);
		const egressProxyPort =
			ctx.egressProxy?.port ??
			(ctx.egressProxyUrl
				? Number(new URL(ctx.egressProxyUrl).port)
				: undefined);
		// Without `PATH`: it names this machine's directories, and a cache key
		// shared between machines would never match.
		const { PATH: _path, ...vars } = buildAppEnvVars(
			appName,
			production,
			liveLinks,
		);
		return portableEnvFingerprint(vars, {
			ports: [
				...Object.values(ports),
				...linkedPortsOf(liveLinks),
				...(egressProxyPort ? [egressProxyPort] : []),
			],
			names: [ctx.root, ctx.projectName, ctx.workspaceId, ...linkedNames],
		});
	}

	function buildAppEnvVarsMap(
		targetApps: Record<string, ResolvedApp>,
		production = false,
	): Record<string, Record<string, string>> {
		const liveLinks = ctx.links;
		const shared = buildEnvVars(production, liveLinks);
		return recordFromKeys(Object.keys(targetApps), (appName) =>
			buildAppEnvVarsWithShared(appName, production, liveLinks, shared),
		);
	}

	async function resolveSecrets(
		explicit: SecretsScopeInput | false | undefined,
		options: {
			app?: string;
			signal?: AbortSignal;
			computed?: Record<string, string>;
		} = {},
	): Promise<Record<string, string>> {
		if (explicit === false) return {};

		const scope =
			explicit ??
			(options.app === undefined ? config.secrets : apps[options.app]?.secrets);
		if (!scope) return {};

		const resolved = resolveScopes(scope, config.secrets);
		if (resolved.length === 0) return {};

		const layers = await Promise.all(
			resolved.map(async (entry) => {
				try {
					return await loadScopeSecrets(entry, {
						signal: options.signal,
						onWait: (ms) => ctx.onSecretsWait?.(ms),
					});
				} catch (error) {
					options.signal?.throwIfAborted();
					// The command's own loader would wait on the same login.
					if (stopsTheRun(error)) throw error;
					warnSecretsOnce(
						entry,
						`Could not load Infisical secrets: ${describeSecretsError(error)}`,
					);
					return {};
				}
			}),
		);

		const values: Record<string, string> = {};
		for (const layer of layers) Object.assign(values, layer);

		const computed = options.computed ?? {};
		warnShadowedSecrets(ctx.root, ctx.envOverrides, Object.keys(values));

		return Object.fromEntries(
			Object.entries(values).filter(([key]) => computed[key] === undefined),
		);
	}

	async function exec(
		cmd: string | readonly string[],
		options?: CommandOptions,
		production = false,
	): Promise<ExecResult> {
		// Its ports would be another checkout's: a command would reach that
		// checkout's database.
		if (ctx.portOffsetProvenance === "unallocated") {
			throw new Error(unallocatedPortsMessage(ctx.root));
		}

		return execTeardown(cmd, options, production);
	}

	/**
	 * {@link exec} without the unallocated-ports refusal, for an integration
	 * stack's `down`: it stops this checkout's stack by its project name and
	 * reaches no port, and refusing would leave the stack running.
	 */
	async function execTeardown(
		cmd: string | readonly string[],
		options?: CommandOptions,
		production = false,
	): Promise<ExecResult> {
		if (options?.app !== undefined && !apps[options.app]) {
			throw new Error(`Unknown app "${options.app}"`);
		}

		const computed: Record<string, string> =
			options?.app === undefined
				? buildEnvVars(production)
				: buildAppEnvVars(options.app, production);

		// Beneath the computed env and anything passed explicitly, like an app's.
		const secrets = await resolveSecrets(options?.secrets, {
			app: options?.app,
			signal: options?.signal,
			computed,
		});

		return execAsync(cmd, ctx.root, computed, {
			...options,
			env: { ...secrets, ...options?.env },
			cwd:
				options?.cwd ??
				(options?.app === undefined ? undefined : apps[options.app]?.cwd),
			unsetEnv: ctx.config.unsetEnv,
		});
	}

	async function buildTaskEnv(
		task: TaskConfig,
		production: boolean,
		signal?: AbortSignal,
	): Promise<Record<string, string>> {
		const computed = task.app
			? buildAppEnvVars(task.app, production)
			: buildEnvVars(production);

		// A guarded app's env carries the proxy; the task's own setting decides.
		const guarded = guardsTask(config.egressGuard, task);
		const borrowsGuard =
			task.app !== undefined &&
			config.egressGuard !== undefined &&
			guardsApp(config.egressGuard, task.app);
		// Beneath what the task's env sets itself, as for an app; an opt-out
		// removes only the values the guard put there.
		const guardEnv = ctx.egressProxyUrl
			? egressEnvFor(ctx.egressProxyUrl)
			: undefined;
		if (guarded && guardEnv) {
			for (const [key, value] of Object.entries(guardEnv)) {
				computed[key] ??= value;
			}
			quietEnvProxyWarning(computed);
		} else if (!guarded && borrowsGuard && guardEnv) {
			for (const key of EGRESS_GUARD_ENV_KEYS) {
				if (computed[key] === guardEnv[key]) delete computed[key];
			}
		}

		const secrets = await resolveSecrets(task.secrets, {
			app: task.app,
			signal,
			computed,
		});
		const env = { ...secrets, ...computed };
		if (guarded) learnTaskEgressHosts(task, env, ctx.egressProxy);
		return env;
	}

	/** One guarded task run's env for `proxy`: its `allowHostsOf` hosts join the allowlist. */
	function learnTaskEgressHosts(
		task: TaskConfig,
		env: Readonly<Record<string, string>>,
		proxy: EgressGuardProxy | undefined,
	): void {
		if (!proxy) return;
		proxy.learnEnv(`task "${task.description ?? task.command}"`, {
			...process.env,
			...env,
		});
	}

	async function startTaskEgressGuard(task: TaskConfig, signal?: AbortSignal) {
		const guard = config.egressGuard;
		if (!guard || !guardsTask(guard, task)) return undefined;

		const reporter = createBlockedEgressReporter((line) =>
			console.warn(formatWarn(line)),
		);
		const [proxy] = await Promise.all([
			startEgressGuardProxy({
				allow: guard.allow,
				mode: guard.mode,
				onBlocked: reporter.report,
				onClose: reporter.flush,
				allowHostsOf: guard.allowHostsOf,
				onEnvWarning: (line) => console.warn(formatWarn(line)),
			}),
			primeGuardedNodeVersion(),
		]);
		try {
			if (guard.allowHostsOf.length > 0) {
				const env = await buildTaskEnv(task, false, signal);
				learnTaskEgressHosts(task, env, proxy);
				// The one process this proxy guards.
				proxy.settleEnvs();
			}
		} catch (error) {
			await proxy.close();
			throw error;
		}
		// Over the task's env, `NODE_OPTIONS` included: merged with the one it has.
		const env = egressEnvFor(proxy.url);
		const taskEnv = {
			...(task.app ? buildAppEnvVars(task.app) : buildEnvVars()),
			...env,
		};
		quietEnvProxyWarning(taskEnv);
		if (taskEnv.NODE_OPTIONS !== undefined) {
			env.NODE_OPTIONS = taskEnv.NODE_OPTIONS;
		}
		return { env, close: () => proxy.close() };
	}

	// Created once, then reused so hooks observe a stable identity.
	let hookContext: HookContext<AnyServices, AnyApps> | null = null;

	const scopedContexts = new WeakMap<
		AbortSignal,
		HookContext<AnyServices, AnyApps>
	>();

	function createHookContext(
		signal: AbortSignal | undefined,
		selection: StartSelection | undefined,
	): HookContext<AnyServices, AnyApps> {
		const execForHook: HookContext<AnyServices, AnyApps>["exec"] = signal
			? (cmd, options) =>
					exec(cmd, {
						...options,
						timeoutMs: options?.timeoutMs ?? 600000,
						signal: anySignal(signal, options?.signal),
					})
			: async (cmd, opts) => exec(cmd, opts);
		const hookActiveApps = (() => {
			if (config.activeApps === undefined) return undefined;
			if (!selection || selection.appNames.length === 0) return ctx.activeApps;
			const base = ctx.activeApps ?? config.activeApps;
			if (!selection.appNames.some((app) => !base.has(app))) return base;
			const next = new Set(base);
			for (const app of selection.appNames) next.add(app);
			return next;
		})();
		return {
			selectedApps: selection ? [...selection.appNames] : Object.keys(apps),
			selectedServices: selection
				? [...selection.requiredServiceKeys]
				: Object.keys(services),
			projectName: ctx.projectName,
			ports,
			urls,
			loopbackUrls,
			publicUrls,
			root: ctx.root,
			isCI: isCI(),
			get portOffset() {
				return ctx.portOffset;
			},
			get portMode() {
				return ctx.portMode;
			},
			get env() {
				return buildEnvVars();
			},
			get extraPorts() {
				const result: Record<string, readonly number[]> = {};
				for (const [name, app] of Object.entries(apps)) {
					if (app.extraPorts?.length) {
						result[name] = allocatedExtraPorts(
							{ [name]: app },
							ports,
							ctx.portMode,
						);
					}
				}
				return result;
			},
			localIp: ctx.localIp,
			captured: ctx.captured,
			get links() {
				return ctx.links;
			},
			...(hookActiveApps !== undefined ? { activeApps: hookActiveApps } : {}),
			...(config.secrets !== undefined ? { secrets: config.secrets } : {}),
			...(signal ? { signal } : {}),
			get egressProxyUrl() {
				return ctx.egressProxyUrl;
			},
			egressEnv: appEgressEnv,
			exec: execForHook,
		};
	}

	function getHookContext(
		signal?: AbortSignal,
		selection: StartSelection | undefined = ctx.selection,
	): HookContext<AnyServices, AnyApps> {
		if (selection) {
			return createHookContext(signal, selection);
		}
		return scopedHookContext(signal);
	}

	function scopedHookContext(
		signal?: AbortSignal,
	): HookContext<AnyServices, AnyApps> {
		if (!signal) {
			hookContext ??= createHookContext(undefined, undefined);
			return hookContext;
		}

		let scoped = scopedContexts.get(signal);
		if (!scoped) {
			scoped = createHookContext(signal, undefined);
			scopedContexts.set(signal, scoped);
		}

		return scoped;
	}

	return {
		buildEnvVars,
		buildAppEnvVars,
		buildPreflightAppEnv,
		buildAppEnvVarsMap,
		buildEnvFingerprint,
		exportedEnv,
		getHookContext,
		exec,
		execTeardown,
		resolveSecrets,
		buildTaskEnv,
		startTaskEgressGuard,
		primeGuardedNodeVersion,
	};
}

/**
 * The names of this machine a guarded process dials directly (`NO_PROXY`):
 * the LAN address, a hosts `tld` other than `localhost`, Tailscale URLs, and
 * `BUNCARGO_URL_HOST`, which code reading a browser variable on the server
 * (a reachable `firebase()` suite's) dials.
 */
export function egressExemptHosts(source: {
	localIp?: string;
	tld?: string;
	tailscaleUrls?: Readonly<Record<string, string>>;
	urlHost?: string;
}): string[] {
	const hosts: string[] = [];
	if (source.localIp) hosts.push(source.localIp);
	if (source.tld && source.tld !== "localhost") hosts.push(`.${source.tld}`);
	for (const url of Object.values(source.tailscaleUrls ?? {})) {
		const hostname = URL.parse(url)?.hostname;
		if (hostname) hosts.push(hostname);
	}
	if (source.urlHost) hosts.push(source.urlHost);
	return hosts;
}
