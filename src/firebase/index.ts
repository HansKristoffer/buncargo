import { mkdirSync } from "node:fs";
import { totalmem } from "node:os";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { getErrorMessage } from "hanzio";
import { childProcessEnv } from "../core/child-env";
import { pollUntil } from "../core/deadline";
import { publicEnvCopies } from "../core/integration-cli";
import { findMonorepoRoot, toPortMap } from "../core/ports";
import {
	cliName,
	effectivePortMode,
	FIREBASE_CONFIG_PATH_ENV,
	urlHostOverride,
} from "../core/runtime-flags";
import {
	fillScopeProjectId,
	readInfisicalProjectId,
} from "../core/secrets/project-config";
import { shellQuote } from "../core/shell-quote";
import {
	getNodeCompileCacheDir,
	getProjectStateDir,
	projectStateFilePath,
	usesExternalProjectState,
} from "../core/state-paths";
import { formatWarn } from "../core/style";
import { isTcpPortOpen } from "../core/tcp-probe";
import type {
	AppConfig,
	AppStopAgain,
	BuncargoIntegration,
	EnvValues,
	IntegrationAppReadyContext,
	IntegrationConfig,
	SecretsScopeInput,
} from "../types";
import { FirebaseCheckouts } from "./checkout-state";
import { firebaseChecks } from "./checks";
import { firebaseCliAt } from "./cli";
import {
	anchorListenHost,
	anchorPort,
	type EmulatorDialOptions,
	EXTERNAL_FIREBASE_PROJECT_LINK,
	emulatorEnv,
	emulatorPorts,
	emulatorPortsInSlab,
	FIREBASE_PUBLIC_ENV,
	type FirebaseEmulator,
	type FirebaseEmulatorPorts,
	firebaseWebConfig,
	generatedFirebaseConfig,
	inspectorAddress,
	inspectorBasePort,
	nodeCodebaseCount,
	prefixExternalFirebasePath,
	selectEmulators,
	suiteListenHost,
	suitePorts,
	uiEnabled,
	unselectedEmulatorEnv,
} from "./emulators";
import {
	buildFunctions,
	computeFunctionsBuildFingerprint,
	type FirebaseFunctionsBuildOptions,
	hasFunctionsBuildOutput,
	readFunctionsBuildStamp,
	watchFunctions,
	writeFunctionsBuildStamp,
} from "./functions-build";
import {
	endRunFunctionsEnv,
	type FirebaseFunctionsEnvOptions,
	functionsEgressChanged,
	functionsEgressEnv,
	functionsSecretDefaults,
	loadFunctionsEnvValues,
	resolveFunctionsSourceDir,
	rewriteRunFunctionsEnv,
	writeRunFunctionsEnv,
} from "./functions-env";
import {
	DEFAULT_JVM_FLAGS,
	describeJavaHeap,
	emulatorCloudSdkDir,
	hasHeapFlag,
	isBrokenJavaHome,
	type JavaHeapByEmulator,
	type JavaHeapOption,
	mergeHeapFlag,
	mergeJvmFlags,
	resolveJavaFlags,
	resolveJavaHeapPlan,
	setsJavaHeap,
} from "./jvm";
import { firebaseMilestones } from "./milestones";
import { firebaseShimPath } from "./path-shims";
import {
	FIREBASE_CONFIG_FILE,
	FIREBASE_GENERATED_CONFIG_FILE,
	type FirebaseProject,
	functionsSourceDirs,
	readFirebaseProject,
} from "./project";
import { ensurePubsubTopics } from "./pubsub";
import {
	emulatorTmpDir,
	markFirebaseTempDir,
	projectLinkDirs,
	removeStaleHubLocators,
} from "./temp-dir";
import {
	ensureProjectLink,
	planFunctionsWatch,
	realpathOfExisting,
} from "./watch-path";
import { functionsWorkersCheck } from "./worker-check";

/**
 * `buncargo/firebase`: the Firebase Emulator Suite, one per checkout.
 *
 * ```ts
 * import { firebase } from "buncargo/firebase";
 * integrations: [firebase({ publicEnvPrefix: "NEXT_PUBLIC_" })]
 * ```
 *
 * The emulators run as the `firebase` app. Their ports live in `firebase.json`
 * and nowhere else, so buncargo writes this checkout's copy beside it
 * (`firebase.buncargo.json`, every port moved by the checkout's offset) and
 * starts the CLI on that. The data is imported on start and exported on stop,
 * which is why the app gets a long stop grace.
 */

export {
	FIREBASE_DEFAULT_PORTS,
	FIREBASE_EMULATORS,
	type FirebaseEmulator,
	firebaseWebConfig,
	UNREACHABLE_EMULATOR_HOST,
} from "./emulators";
export { DEFAULT_JVM_FLAGS };
export type {
	FirebaseFunctionsBuildOptions,
	FirebaseFunctionsEnvOptions,
	JavaHeapByEmulator,
	JavaHeapOption,
};
export { summaryLine } from "./functions-build";
export {
	BUNCARGO_FUNCTIONS_ENV_HEADER,
	isReservedFunctionsEnvKey,
	isValidFunctionsEnvKey,
	renderFunctionsEnvFile,
	resolveFunctionsSourceDir,
	serializeFunctionsEnvEntry,
} from "./functions-env";
export {
	FIREBASE_CONFIG_FILE,
	FIREBASE_GENERATED_CONFIG_FILE,
	type FirebaseProject,
	readFirebaseProject,
} from "./project";
export { ensurePubsubTopics } from "./pubsub";
export { emulatorTmpDir, isStaleHubLocator } from "./temp-dir";

/**
 * The `describe` row (`buncargo url`, `status`, `env`) naming where a
 * debugger attaches to the shared Functions worker: `host:port`, what
 * Chrome's `chrome://inspect` targets, VS Code's `attach` and
 * `node inspect` take.
 */
const FUNCTIONS_INSPECTOR_LABEL = "Functions inspector";

/** The app the emulator suite runs as. */
export const FIREBASE_APP = "firebase";

/** Where the emulators' data is kept between runs, relative to the workdir. */
export const FIREBASE_DEFAULT_DATA_DIR = ".firebase-emulator-data";

/** Time to export the data on stop before the suite is killed. */
const DEFAULT_STOP_GRACE_MS = 60_000;

/** The first start downloads the emulators' jars. */
const READY_TIMEOUT_MS = 180_000;

/**
 * firebase-tools (13.10 and later) lists the functions by loading the bundle
 * in a separate process and gives up after `FUNCTIONS_DISCOVERY_TIMEOUT`
 * seconds, 10 by default. A large bundle on a busy machine takes longer; the
 * emulators then report ready with no functions.
 */
const FUNCTIONS_DISCOVERY_TIMEOUT_ENV = "FUNCTIONS_DISCOVERY_TIMEOUT";

/**
 * The `firebase` app's variable holding the inspector port this checkout
 * moved `inspectFunctions` to: the command is written with base ports, so
 * the flag reads it from here (`appEnv`).
 */
const INSPECTOR_PORT_ENV = "FIREBASE_FUNCTIONS_INSPECTOR_PORT";

/**
 * The highest `inspectFunctions` base port: firebase-tools takes 1024..65535
 * (`parseInspectionPort`), and a checkout's offset can reach 9000.
 */
const MAX_INSPECTOR_BASE_PORT = 65_535 - 9_000;

/** The discovery timeout buncargo sets when the config and shell set none. */
const DEFAULT_FUNCTIONS_DISCOVERY_TIMEOUT_S = 60;

/**
 * The discovery timeout when the Functions emulator runs, beneath the
 * config's own `env`; nothing when the shell or root `.env` sets one.
 */
function functionsDiscoveryEnv(
	selected: readonly string[],
	inherited: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
	if (!selected.includes("functions")) return {};
	if (inherited?.[FUNCTIONS_DISCOVERY_TIMEOUT_ENV]) return {};
	return {
		[FUNCTIONS_DISCOVERY_TIMEOUT_ENV]: String(
			DEFAULT_FUNCTIONS_DISCOVERY_TIMEOUT_S,
		),
	};
}

/** What to say when firebase-tools could not list the functions. */
function functionsDiscoveryHint(): string {
	return `Firebase could not list the Cloud Functions ("Cannot determine backend specification"): loading the functions bundle either threw (its error is above) or took longer than ${FUNCTIONS_DISCOVERY_TIMEOUT_ENV} seconds (buncargo sets ${DEFAULT_FUNCTIONS_DISCOVERY_TIMEOUT_S} unless the config or shell sets it). For a slow load, raise ${FUNCTIONS_DISCOVERY_TIMEOUT_ENV} in the config's env, then \`buncargo restart firebase\`.`;
}

/**
 * How far this checkout moved the suite: every emulator port moves by what
 * the `firebase` app's own port did.
 */
function suiteOffset(
	raw: Record<string, unknown>,
	appPort: number | undefined,
): number {
	const base = anchorPort(raw);
	return (appPort ?? base) - base;
}

/**
 * What to say at start when the Functions emulator will not see a changed
 * bundle in this checkout (see `watch-path.ts`), and what buncargo does
 * about it.
 */
function reloadWarning(
	reason: string,
	how: { persists: boolean; rebuilds: boolean },
): string {
	let instead =
		"run `buncargo restart firebase` after a rebuild to load it (the data is kept)";
	if (!how.persists) {
		instead =
			"run `buncargo restart firebase` after a rebuild to load it (persist is off, so a restart starts the emulators empty)";
	} else if (how.rebuilds) {
		instead =
			"buncargo restarts the emulators after each functionsBuild.watch rebuild instead (the data is kept)";
	}
	return `The Functions emulator will not load rebuilt functions in this checkout: its file watcher ignores every path with a folder starting with a dot, and ${reason}. So ${instead}.`;
}

export interface FirebaseIntegrationOptions {
	/** The directory holding `firebase.json`, relative to the monorepo root. Default: the root */
	workdir?: string;
	/**
	 * Use only `node_modules/.bin/firebase` under this directory (absolute or
	 * relative to the checkout root). Lets an external config pin its own
	 * firebase-tools without moving firebase.json or changing the checkout.
	 */
	cliDir?: string;
	/** Firebase config file relative to `workdir`. Default: `"firebase.json"`. */
	configFile?: string;
	/**
	 * The project the emulators run as. Default: `.firebaserc`'s default
	 * project, else `demo-<projectPrefix>`. A `demo-` id can never reach a real
	 * Firebase project; any other id reaches it for products not emulated.
	 */
	projectId?: string;
	/**
	 * Emulators to start (`--only`). Default: every one `firebase.json`
	 * configures, except Hosting and App Hosting, which would serve the app
	 * buncargo already runs.
	 */
	emulators?: readonly FirebaseEmulator[];
	/**
	 * Prefixes for browser copies of the emulator hosts and project id:
	 * `"NEXT_PUBLIC_"`, `"VITE_"`, `["NEXT_PUBLIC_", "EXPO_PUBLIC_"]`.
	 */
	publicEnvPrefix?: string | readonly string[];
	/**
	 * What the emulator variables of an emulator the web SDK dials (auth,
	 * Firestore, Realtime Database, Storage, Functions) hold when this run
	 * does not start it. `"unreachable"` sets them to `127.0.0.1:9`, where
	 * nothing answers, so a client fails at once instead of falling back to
	 * the SDK's default port, which may be another checkout's emulator.
	 * `"unset"` leaves them out, for a project that reaches the real product.
	 * `publicEnvPrefix` copies follow. Default: `"unreachable"` when the
	 * project id starts with `"demo-"` (which can reach nothing real), else
	 * `"unset"`.
	 */
	unselectedEmulators?: "unreachable" | "unset";
	/**
	 * Variable to write the browser SDK's config into, as JSON for
	 * `initializeApp`: the emulated `projectId`, a fake `apiKey`,
	 * `authDomain: "localhost"` and `storageBucket: "<projectId>.appspot.com"`
	 * (`"NEXT_PUBLIC_FIREBASE_CONFIG"`). Written as named, without
	 * `publicEnvPrefix`.
	 */
	webConfigEnv?: string;
	/**
	 * Let other machines reach the emulators and the Emulator UI: every
	 * listener `firebase.json` gives no host binds `0.0.0.0` instead of
	 * `127.0.0.1`, and the browser's variables (`publicEnvPrefix` copies,
	 * `webConfigEnv`'s `authDomain`) name `BUNCARGO_URL_HOST`, so a page
	 * opened at that host reaches them. Server-side variables keep
	 * `127.0.0.1`. Without `BUNCARGO_URL_HOST` the browser's variables keep
	 * `127.0.0.1` too. Anyone who can reach the host can then read and write
	 * the emulators' data: the emulators check no credentials beyond the
	 * project's own rules. Default: `false`
	 */
	reachable?: boolean;
	/**
	 * Keep the emulators' data between runs: imported on start, exported on
	 * stop and restart. A directory relative to the workdir, or false to start
	 * empty every time. Default: `.firebase-emulator-data`. Delete the
	 * directory to start over.
	 */
	persist?: string | false;
	/** How long the suite gets to export its data on stop. Default: 60000 */
	stopGraceMs?: number;
	/**
	 * How long after `Shutting down emulators.` (the export is done by then)
	 * the suite gets SIGTERM again, which skips the Functions emulator's wait
	 * for queued calls (up to a minute). `false` lets it wait. Default: 2000
	 */
	stopAgainAfterMs?: number | false;
	/**
	 * Max heap (`-Xmx<size>`) of the emulators' JVMs, passed as an argument by
	 * a `java` first on the `firebase` app's `PATH`. `"auto"` caps Firestore at
	 * `1g..2g` (a quarter of system RAM, floored) and Pub/Sub, Storage and
	 * Realtime Database at `"512m"`; pass an explicit size like `"4g"` to apply
	 * one limit to every emulator, or a per-emulator object
	 * (`{ firestore: "2g", pubsub: "512m" }`). A `-Xmx` in `JAVA_TOOL_OPTIONS`,
	 * `JDK_JAVA_OPTIONS` or `_JAVA_OPTIONS` wins.
	 */
	javaHeap?: JavaHeapOption;
	/**
	 * Extra JVM arguments passed to every emulator JVM via the `java` PATH shim
	 * (and `CLOUD_PUBSUB_EMULATOR_OPTS` when `JAVA_HOME` is set). Defaults to
	 * `["-XX:ActiveProcessorCount=2", "-XX:TieredStopAtLevel=1"]` to bound JVM
	 * thread counts on high-core hosts and speed up cold emulator starts. Set
	 * `false` to pass no extra JVM flags.
	 */
	javaFlags?: readonly string[] | false;
	/**
	 * Clear `GOOGLE_APPLICATION_CREDENTIALS` and point `CLOUDSDK_CONFIG` at an
	 * empty directory inside the emulator temp dir for the `firebase` app,
	 * sibling apps, and exported link env, so developer `gcloud` / ADC
	 * credentials never leak into local demo emulators. Google's auth library
	 * still reads gcloud's application default credentials from
	 * `$HOME/.config/gcloud`, whatever `CLOUDSDK_CONFIG` says; behind the egress
	 * guard their refresh is blocked and logged once as harmless.
	 * Default: `true` when `projectId` starts with `"demo-"`, else `false`.
	 */
	isolateCredentials?: boolean;
	/**
	 * Pub/Sub topics created idempotently against the Pub/Sub emulator as soon
	 * as `firebase` becomes ready, before downstream `startAfter` apps or
	 * `seed.afterApps` run.
	 */
	pubsubTopics?: readonly string[];
	/**
	 * Render a filtered, `0o600`-mode `.env` file for the Cloud Functions
	 * emulator before servers start (and restore/remove it on exit). When the
	 * egress guard covers the `firebase` app, the run's `HTTP_PROXY`,
	 * `HTTPS_PROXY`, `NO_PROXY` and `NODE_USE_ENV_PROXY` are written into it
	 * too, kept right if the proxy moves.
	 */
	functionsEnv?: FirebaseFunctionsEnvOptions;
	/**
	 * Build the functions before the Functions emulator starts, and again on
	 * change. Only when the run starts the `functions` emulator.
	 */
	functionsBuild?: FirebaseFunctionsBuildOptions;
	/**
	 * Start the Functions emulator with `--inspect-functions`, firebase-tools'
	 * debug mode: one shared worker for every function instead of one per
	 * function, one execution at a time, no function timeouts, and a Node
	 * inspector. `true` puts the inspector on 9229 moved by the checkout's
	 * offset; a number is the base port to move instead. Only when the run
	 * starts the `functions` emulator. It pays for a large bundle (each worker
	 * loads all of it) or for debugging; an HTTPS function that calls another
	 * function and waits for it would wait forever. Default: `false`.
	 */
	inspectFunctions?: boolean | number;
}

/** Emulators that run on a JVM (the rest run on Node or a native binary). */
const JAVA_EMULATORS: readonly FirebaseEmulator[] = [
	"firestore",
	"database",
	"pubsub",
	"storage",
];

/**
 * The second SIGTERM that skips the Functions emulator's wait for its work
 * queue (`WorkQueue.flush`, up to 60 s while triggers keep coming). The line
 * comes after the `persist` export (`controller.js`: `onExit` exports, then
 * `cleanShutdown` logs it), so nothing is left to save by then. firebase-tools
 * ignores a signal within 100 ms of the last one; the default profile's clean
 * stop takes under a second, so 2 s lets it finish on its own.
 */
const FIREBASE_STOP_AGAIN: AppStopAgain = {
	pattern: /emulators: Shutting down emulators\./,
	afterMs: 2000,
};

export function firebase(
	options: FirebaseIntegrationOptions = {},
): BuncargoIntegration<{
	apps: typeof FIREBASE_APP;
	options: { firebase: FirebaseIntegrationOptions };
}> {
	if (options.cliDir !== undefined && !options.cliDir.trim()) {
		throw new Error(
			"Set firebase({ cliDir }) to the directory containing node_modules, or omit it to discover the Firebase CLI.",
		);
	}
	const workdirOption = options.workdir;
	const configFile = options.configFile ?? FIREBASE_CONFIG_FILE;
	const stopAgainAfterMs = options.stopAgainAfterMs;
	if (
		stopAgainAfterMs !== undefined &&
		stopAgainAfterMs !== false &&
		!(Number.isFinite(stopAgainAfterMs) && stopAgainAfterMs >= 100)
	) {
		throw new Error(
			`firebase({ stopAgainAfterMs: ${stopAgainAfterMs} }) must be 100 or more (firebase-tools ignores a signal within 100 ms of the last), or false to let the suite wait for its functions.`,
		);
	}
	const resolvedJavaHeapPlan = resolveJavaHeapPlan(
		options.javaHeap,
		totalmem(),
	);
	const resolvedJavaFlags = resolveJavaFlags(options.javaFlags);
	// Beside the configured file: `--config` makes its directory the project
	// directory where `functions.source` and rules paths resolve from.
	const generatedConfigInWorkdir = normalize(
		join(dirname(configFile), FIREBASE_GENERATED_CONFIG_FILE),
	);
	const workdirOf = (root: string) => resolve(root, workdirOption ?? ".");
	const listenHost = suiteListenHost(options.reachable === true);
	const dataDir =
		options.persist === false
			? undefined
			: (options.persist ?? FIREBASE_DEFAULT_DATA_DIR);

	const checkouts = new FirebaseCheckouts();

	const projectOf = (root: string): FirebaseProject => {
		const existing = checkouts.get(root)?.config;
		if (existing) return existing.project;
		return readFirebaseProject(workdirOf(root), configFile);
	};

	/** What `config()` selected for the checkout, else what it would select. */
	const selectedOf = (root: string): readonly FirebaseEmulator[] =>
		checkouts.configOf(root)?.selected ??
		selectEmulators(projectOf(root).raw, options.emulators);

	const shouldIsolateCredentials = (root: string) => {
		const state = checkouts.configOf(root);
		const activeProjectId =
			state?.resolvedProjectId ??
			options.projectId ??
			state?.project.defaultProject;
		return (
			options.isolateCredentials ??
			activeProjectId?.startsWith("demo-") ??
			false
		);
	};

	const isActiveForProfile = (activeApps: ReadonlySet<string> | undefined) =>
		activeApps === undefined || activeApps.has(FIREBASE_APP);

	/**
	 * The `functionsEnv` file, relative to the root (`doctor`'s gitignore
	 * check) and absolute (the write); undefined without `functionsEnv`.
	 */
	const functionsEnvPaths = (root: string) => {
		const fnEnv = options.functionsEnv;
		if (!fnEnv) return undefined;
		const target =
			fnEnv.path ??
			join(
				dirname(configFile),
				resolveFunctionsSourceDir(projectOf(root).raw),
				".env",
			);
		if (!target) return undefined;
		return {
			rel: normalize(join(workdirOption ?? ".", target)),
			abs: resolve(workdirOf(root), target),
		};
	};

	const tmpDirOf = (root: string): string =>
		checkouts.get(root)?.config?.tmpDir ?? emulatorTmpDir(root);

	/**
	 * What keeps a developer's Google credentials out of a demo project's
	 * apps and its exported env; undefined when the project is not isolated.
	 */
	const credentialIsolation = (root: string) =>
		shouldIsolateCredentials(root)
			? {
					GOOGLE_APPLICATION_CREDENTIALS: "",
					CLOUDSDK_CONFIG: emulatorCloudSdkDir(tmpDirOf(root)),
				}
			: undefined;

	// What a start warning says buncargo does when the emulator cannot reload.
	const reloadFallback = {
		persists: dataDir !== undefined,
		rebuilds: options.functionsBuild?.watch !== undefined,
	};

	/**
	 * Make (or keep) the link standing in for a checkout under a hidden
	 * folder, and mark its folder for `gc`, once per run (`beforeServers`).
	 * One that cannot be made warns once and leaves `linkProblem` set.
	 */
	const ensureCheckoutLink = async (root: string) => {
		const plan = checkouts.configOf(root)?.watchPlan;
		if (plan?.kind !== "link") return;
		const checkout = checkouts.of(root);
		try {
			ensureProjectLink(plan.link, plan.projectDir);
			checkout.linkProblem = undefined;
		} catch (error) {
			const reason = `the link to the project at ${plan.link} could not be made (${getErrorMessage(error)})`;
			checkout.linkProblem = reason;
			console.warn(formatWarn(reloadWarning(reason, reloadFallback)));
			return;
		}
		await markFirebaseTempDir(dirname(plan.link), root);
	};

	/**
	 * `--config` for a checkout under a hidden folder: the config through the
	 * link `beforeServers` made, else the config itself when it could not.
	 * `undefined` when no link is planned. Reads nothing from disk: `appEnv`
	 * also serves `buncargo env` and `secrets`.
	 */
	const linkedConfigPath = (root: string): string | undefined => {
		const plan = checkouts.configOf(root)?.watchPlan;
		if (plan?.kind !== "link") return undefined;
		const dir =
			checkouts.get(root)?.linkProblem === undefined
				? plan.link
				: plan.projectDir;
		return join(dir, FIREBASE_GENERATED_CONFIG_FILE);
	};

	/** Say once, as the suite is first ready, that rebuilds will not reload. */
	const warnUnreloadable = (root: string, watching: boolean) => {
		const plan = checkouts.configOf(root)?.watchPlan;
		const checkout = checkouts.of(root);
		if (plan?.kind !== "unfixable" || checkout.warnedUnfixable) return;
		checkout.warnedUnfixable = true;
		const how = {
			...reloadFallback,
			rebuilds: reloadFallback.rebuilds && watching,
		};
		console.warn(formatWarn(reloadWarning(plan.reason, how)));
	};

	/** Why the emulator will not reload this checkout's functions, if it will not. */
	const reloadProblem = (root: string): string | undefined => {
		const plan = checkouts.configOf(root)?.watchPlan;
		if (plan?.kind === "unfixable") return plan.reason;
		return checkouts.get(root)?.linkProblem;
	};

	const useSlabPorts = (root: string): boolean =>
		effectivePortMode(checkouts.configOf(root)?.portMode) === "slab";

	const resolveSuitePorts = (
		root: string,
		raw: Record<string, unknown>,
		selected: readonly FirebaseEmulator[],
		appPort: number | undefined,
		dial: EmulatorDialOptions = {},
	): { ports: FirebaseEmulatorPorts; nextPort?: number } => {
		if (appPort !== undefined && useSlabPorts(root)) {
			return emulatorPortsInSlab(raw, selected, appPort, dial);
		}
		return {
			ports: emulatorPorts(raw, selected, suiteOffset(raw, appPort), dial),
		};
	};

	const buildEmulatorEnv = (
		root: string,
		raw: Record<string, unknown>,
		selected: readonly FirebaseEmulator[],
		projectId: string,
		appPort: number | undefined,
	): Record<string, string> => {
		const unreachable =
			(options.unselectedEmulators ??
				(projectId.startsWith("demo-") ? "unreachable" : "unset")) ===
			"unreachable"
				? unselectedEmulatorEnv(selected)
				: {};
		const env = {
			...unreachable,
			...emulatorEnv(
				selected,
				resolveSuitePorts(root, raw, selected, appPort, { listenHost }).ports,
				projectId,
			),
		};
		// A reachable suite is dialed by other machines' browsers at the URL
		// host; servers on this machine keep loopback.
		const browserHost = options.reachable ? urlHostOverride() : undefined;
		const browserEnv = browserHost
			? {
					...unreachable,
					...emulatorEnv(
						selected,
						resolveSuitePorts(root, raw, selected, appPort, {
							listenHost,
							wildcardHost: browserHost,
						}).ports,
						projectId,
					),
				}
			: env;
		return {
			...env,
			...(options.webConfigEnv
				? {
						[options.webConfigEnv]: firebaseWebConfig(projectId, browserHost),
					}
				: {}),
			...publicEnvCopies(
				Object.fromEntries(
					FIREBASE_PUBLIC_ENV.map((name) => [name, browserEnv[name]]),
				),
				options.publicEnvPrefix,
			),
		};
	};

	/**
	 * Write the checkout's Functions `.env` again from what it was rendered
	 * from: after a build emptied the folder, or with the proxy's new address.
	 */
	const rewriteFunctionsEnv = (
		root: string,
		egressEnv?: Readonly<Record<string, string>>,
	) => {
		const written = checkouts.get(root)?.functionsEnv;
		if (!written) return;
		const render = {
			exclude: options.functionsEnv?.exclude,
			isolateCredentials: shouldIsolateCredentials(root),
		};
		rewriteRunFunctionsEnv(written, render, egressEnv);
	};

	const functionsSelected = (root: string) =>
		selectedOf(root).includes("functions");

	/**
	 * Where this checkout's shared worker inspector listens, from the
	 * `firebase` app's allocated port; undefined when `config` did not start
	 * the app with the flag.
	 */
	const inspectorOf = (
		root: string,
		appPort: number | undefined,
	): { port: number; address: string } | undefined => {
		const state = checkouts.configOf(root);
		const inspector = state?.inspectorBase;
		if (!state || inspector === undefined) return undefined;
		const raw = projectOf(root).raw;
		const slabPort =
			appPort !== undefined && useSlabPorts(root)
				? emulatorPortsInSlab(raw, state.selected, appPort).nextPort
				: undefined;
		const port = slabPort ?? inspector + suiteOffset(raw, appPort);
		return { port, address: inspectorAddress(raw, port) };
	};

	const functionsOutputDir = (root: string): string =>
		resolve(
			workdirOf(root),
			dirname(configFile),
			resolveFunctionsSourceDir(projectOf(root).raw),
		);

	const functionsBuildStampPath = (root: string): string =>
		projectStateFilePath(root, "firebase-functions-build.stamp.json");

	const recordFunctionsBuildStamp = (
		root: string,
		build: FirebaseFunctionsBuildOptions,
		outputDir: string,
	): void => {
		const fingerprint = computeFunctionsBuildFingerprint({
			build,
			watchDir: resolve(root, build.cwd ?? "."),
			outputDir,
		});
		if (fingerprint) {
			writeFunctionsBuildStamp(functionsBuildStampPath(root), {
				fingerprint,
				outputDir,
			});
		}
	};

	const startEarlyPubsub = (
		root: string,
		appPort: number | undefined,
	): void => {
		const topics = options.pubsubTopics;
		const state = checkouts.configOf(root);
		if (!topics?.length || !state || !state.selected.includes("pubsub")) return;
		const checkout = checkouts.of(root);
		if (checkout.earlyPubsub) return;

		const { ports } = resolveSuitePorts(
			root,
			state.project.raw,
			state.selected,
			appPort,
		);
		const pubsubPort = ports.port.pubsub;
		const pubsubHost = ports.host.pubsub ?? "127.0.0.1";
		if (pubsubPort === undefined) return;

		const controller = new AbortController();
		const { signal } = controller;
		const promise = (async () => {
			const open = await pollUntil(
				() => isTcpPortOpen(pubsubPort, pubsubHost, 500, signal),
				{
					timeoutMs: 30_000,
					intervalMs: 100,
					signal,
				},
			);
			if (!open) return;
			signal.throwIfAborted();
			await ensurePubsubTopics({
				host: pubsubHost,
				port: pubsubPort,
				projectId: state.resolvedProjectId,
				topics,
				signal,
			});
		})();
		// Avoid unhandled rejection if the run aborts before `onAppReady` awaits it.
		void promise.catch(() => {});
		checkout.earlyPubsub = {
			abort: () => controller.abort(),
			promise,
		};
	};

	/** `functionsBuild.watch` for the `firebase` app's process that became ready. */
	const watchCheckoutFunctions = (app: IntegrationAppReadyContext) => {
		const { root } = app;
		const build = options.functionsBuild;
		const watch = build?.watch;
		const checkout = checkouts.of(root);
		const exec = checkout.buildExec;
		if (!build || !watch || !exec || !app.signal) return;
		const outputDir = functionsOutputDir(root);
		watchFunctions(app, {
			build: { ...build, watch },
			exec,
			run: checkout,
			outputDir,
			watchDir: resolve(root, build.cwd ?? "."),
			persists: dataDir !== undefined,
			reloadProblem: () => reloadProblem(root),
			rewriteEnv: () => rewriteFunctionsEnv(root),
			onBuildSucceeded: () => recordFunctionsBuildStamp(root, build, outputDir),
		});
	};

	return {
		name: "firebase",

		// `profiles.<name>.integrations: { firebase: { ... } }`: the same
		// integration, built with the profile's options over these.
		withOptions(overrides: Partial<FirebaseIntegrationOptions>) {
			return firebase({ ...options, ...overrides });
		},

		config(config, ctx) {
			const root = ctx?.root ?? findMonorepoRoot();
			const external = ctx?.external ?? usesExternalProjectState(root);
			checkouts.lastRoot = root;
			const read = readFirebaseProject(workdirOf(root), configFile);
			const selected = selectEmulators(read.raw, options.emulators);
			const raw = read.raw;

			const projectId =
				options.projectId ??
				read.defaultProject ??
				`demo-${config.projectPrefix}`;
			const inspector = selected.includes("functions")
				? inspectorBasePort(options.inspectFunctions)
				: undefined;
			const externalFirebaseDir = external
				? projectStateFilePath(root, "firebase")
				: undefined;
			const externalProjectLink = externalFirebaseDir
				? {
						link: join(externalFirebaseDir, EXTERNAL_FIREBASE_PROJECT_LINK),
						target: dirname(read.path),
					}
				: undefined;
			const watchPlan = selected.includes("functions")
				? planFunctionsWatch({
						projectDir:
							externalFirebaseDir ??
							resolve(workdirOf(root), dirname(configFile)),
						sources: external
							? functionsSourceDirs(raw).map((source) =>
									prefixExternalFirebasePath(source),
								)
							: functionsSourceDirs(raw),
						linkDirs: projectLinkDirs(root),
						realpath: realpathOfExisting,
					})
				: undefined;
			const checkout = checkouts.of(root);
			checkout.config = {
				project: read,
				selected,
				resolvedProjectId: projectId,
				configSecrets: config.secrets,
				portMode: config.options?.portMode,
				tmpDir: emulatorTmpDir(root),
				external,
				externalProjectLink,
				inspectorBase: inspector,
				watchPlan,
			};
			const base = anchorPort(raw);

			if (
				inspector !== undefined &&
				(!Number.isInteger(inspector) ||
					inspector < 1024 ||
					inspector > MAX_INSPECTOR_BASE_PORT)
			) {
				throw new Error(
					`firebase({ inspectFunctions: ${inspector} }) must be true or a base port from 1024 to ${MAX_INSPECTOR_BASE_PORT}.`,
				);
			}
			if (inspector !== undefined && config.apps?.[FIREBASE_APP]) {
				throw new Error(
					`firebase({ inspectFunctions }) starts the integration's own "${FIREBASE_APP}" app with --inspect-functions, and this config defines apps.${FIREBASE_APP} itself: remove one of them.`,
				);
			}
			const codebases = nodeCodebaseCount(raw);
			if (inspector !== undefined && codebases > 1) {
				throw new Error(
					`firebase({ inspectFunctions }) needs a single Node.js functions codebase: ${configFile} lists ${codebases}, and firebase-tools refuses one inspector port for several ("Cannot debug on a single port with multiple codebases").`,
				);
			}

			const generatedConfigPath = externalFirebaseDir
				? join(externalFirebaseDir, FIREBASE_GENERATED_CONFIG_FILE)
				: normalize(join(workdirOption ?? ".", generatedConfigInWorkdir));
			const effectiveDataDir =
				dataDir === undefined
					? undefined
					: external && !isAbsolute(dataDir)
						? resolve(getProjectStateDir(root), dataDir)
						: dataDir;

			const command = [
				shellQuote(firebaseCliAt(root, workdirOf(root), options.cliDir).bin),
				"emulators:start",
				"--config",
				// Under a hidden folder (including `~/.buncargo/external`), through
				// the non-dot-folder link `beforeServers` makes.
				watchPlan?.kind === "link"
					? `"$${FIREBASE_CONFIG_PATH_ENV}"`
					: external
						? shellQuote(generatedConfigPath)
						: shellQuote(generatedConfigInWorkdir),
				"--project",
				shellQuote(projectId),
				...(selected.length > 0 ? ["--only", selected.join(",")] : []),
				...(inspector !== undefined
					? [
							process.platform === "win32"
								? `--inspect-functions=%${INSPECTOR_PORT_ENV}%`
								: `--inspect-functions="$${INSPECTOR_PORT_ENV}"`,
						]
					: []),
				...(effectiveDataDir
					? [
							"--import",
							shellQuote(effectiveDataDir),
							"--export-on-exit",
							shellQuote(effectiveDataDir),
						]
					: []),
			].join(" ");
			// Stale `hub-<projectId>.json` locators and `fire_emu_*.sock` sockets
			// are cleaned in JS by `beforeApp` (including on respawn), avoiding an
			// extra `find` fork on every emulator spawn.
			const startCommand =
				process.platform === "win32" ? command : `exec ${command}`;

			const apps: Record<string, AppConfig> = { ...(config.apps ?? {}) };
			apps[FIREBASE_APP] ??= {
				port: base,
				// Where the UI listens, so its URLs never name an address it refuses.
				host: anchorListenHost(raw, listenHost),
				extraPorts: [
					...suitePorts(emulatorPorts(raw, selected, 0), base),
					...(inspector !== undefined ? [inspector] : []),
				],
				devCommand: startCommand,
				cwd: workdirOption,
				readyWhen: /All emulators ready/,
				healthTimeout: READY_TIMEOUT_MS,
				stopGraceMs: options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS,
				// Its JVMs run detached; one the CLI leaves keeps its port.
				stopDescendants: true,
				stopAgain:
					options.stopAgainAfterMs === false
						? undefined
						: {
								...FIREBASE_STOP_AGAIN,
								afterMs:
									options.stopAgainAfterMs ?? FIREBASE_STOP_AGAIN.afterMs,
							},
				ephemeralData: options.persist === false,
				milestones: firebaseMilestones(checkout.reloadTracker),
				captures: {
					firebaseOom: {
						pattern: /java\.lang\.OutOfMemoryError[^\r\n]*/,
						as: "event",
					},
					firebaseDiscoveryTimeout: {
						pattern: /Cannot determine backend specification[^\r\n]*/,
						as: "event",
					},
					firebaseFunctionsLoadFailed: {
						pattern:
							/functions:\s+Failed to load function definition from source[^\r\n]*/,
						as: "event",
					},
					firebaseFunctionsLoaded: {
						pattern:
							/functions:\s+Loaded functions definitions from source[^\r\n]*/,
						as: "event",
					},
					...(options.pubsubTopics?.length && selected.includes("pubsub")
						? {
								firebasePubsubReady: {
									pattern:
										/pubsub:\s+(?:Pub\/Sub Emulator logging to|Server started)[^\r\n]*/i,
									as: "event" as const,
								},
							}
						: {}),
				},
			};

			const userEnv = config.env;

			return {
				...config,
				apps,
				generatedFiles: [
					...(config.generatedFiles ?? []),
					{
						path: generatedConfigPath,
						gitignore: !external,
						render: (renderCtx) =>
							`${JSON.stringify(
								generatedFirebaseConfig(
									raw,
									selected,
									resolveSuitePorts(
										root,
										raw,
										selected,
										renderCtx.ports[FIREBASE_APP],
									).ports,
									projectId,
									listenHost,
									external
										? { projectLink: EXTERNAL_FIREBASE_PROJECT_LINK }
										: undefined,
								),
								null,
								2,
							)}\n`,
					},
				],
				env: (ports, urls, envCtx): EnvValues => {
					if (!isActiveForProfile(envCtx.activeApps)) {
						return userEnv?.(ports, urls, envCtx) ?? {};
					}
					return {
						...buildEmulatorEnv(
							root,
							raw,
							selected,
							projectId,
							(ports as Record<string, number>)[FIREBASE_APP],
						),
						...functionsDiscoveryEnv(selected, envCtx.env),
						...userEnv?.(ports, urls, envCtx),
					};
				},
			} as IntegrationConfig;
		},

		// The hub announces itself in `$TMPDIR/hub-<project id>.json`. With one
		// shared temp dir, two checkouts on the same project id read each
		// other's hub, so each gets its own.
		appEnv: (app) => {
			if (!isActiveForProfile(app.activeApps)) return undefined;

			const tmpDir = tmpDirOf(app.root);
			const credentials = credentialIsolation(app.root);
			// No credentials to find: Google's auth library would only probe
			// the GCE metadata server, which the egress guard blocks and logs.
			const isolation = credentials && {
				...credentials,
				METADATA_SERVER_DETECTION: "none",
			};

			if (app.name !== FIREBASE_APP) return isolation;

			const env: Record<string, string> = {
				TMPDIR: tmpDir,
			};
			if (
				process.env.NODE_COMPILE_CACHE === undefined &&
				process.env.NODE_DISABLE_COMPILE_CACHE === undefined
			) {
				env.NODE_COMPILE_CACHE = getNodeCompileCacheDir();
			}

			const inspector = inspectorOf(app.root, app.port);
			if (inspector) env[INSPECTOR_PORT_ENV] = String(inspector.port);

			if (isBrokenJavaHome(process.env.JAVA_HOME)) {
				env.JAVA_HOME = "";
			}

			const configPath = linkedConfigPath(app.root);
			if (configPath) env[FIREBASE_CONFIG_PATH_ENV] = configPath;

			Object.assign(env, isolation);

			const heapPlan = setsJavaHeap(process.env)
				? undefined
				: resolvedJavaHeapPlan;
			// Default tuning flags apply only when the suite runs a JVM emulator
			// (or configures `javaHeap`), so Functions/Auth-only suites do not
			// write a `java` shim or touch `tmpDir` on read-only `appEnv` calls.
			const applyDefaultFlags =
				options.javaFlags !== undefined ||
				resolvedJavaHeapPlan !== undefined ||
				selectedOf(app.root).some((name) => JAVA_EMULATORS.includes(name));
			const effectiveJavaFlags = applyDefaultFlags ? resolvedJavaFlags : [];
			const jvm =
				heapPlan || effectiveJavaFlags.length > 0
					? { heap: heapPlan, flags: effectiveJavaFlags }
					: undefined;
			// Built on every spawn: no hook runs when a respawn finds the proxy
			// moved. A shim is rewritten only when its content changed, so
			// `buncargo env` after a run writes nothing. The app's own `PATH`
			// goes beneath the shims: under `node: "project"` the `node` shim
			// wraps the chosen Node, which the CLI and its function workers
			// (`process.execPath`) run on.
			const shims = firebaseShimPath(
				tmpDir,
				app.egressEnv,
				jvm,
				app.path ?? childProcessEnv().PATH,
			);
			if (shims) env.PATH = shims.path;
			const fallbackHeap = heapPlan?.default ?? heapPlan?.firestore;
			if (fallbackHeap && !shims?.java) {
				// No `java` shim (Windows, or no `java` on PATH): the JVM
				// echoes this variable, but the heap still applies.
				env.JAVA_TOOL_OPTIONS = mergeHeapFlag(
					process.env.JAVA_TOOL_OPTIONS,
					fallbackHeap,
				);
			}
			const javaHome = process.env.JAVA_HOME?.trim();
			if (javaHome && !isBrokenJavaHome(javaHome)) {
				// The Pub/Sub emulator's launcher runs `$JAVA_HOME/bin/java`
				// when it is set, not the `java` shim, and passes these (after
				// `$JAVA_OPTS`) as arguments.
				const pubsubHeap = heapPlan?.pubsub ?? heapPlan?.default;
				const pubsubFlags = [
					...(pubsubHeap && !hasHeapFlag(process.env.JAVA_OPTS)
						? [`-Xmx${pubsubHeap}`]
						: []),
					...effectiveJavaFlags,
				];
				const mergedPubsub = mergeJvmFlags(
					process.env.CLOUD_PUBSUB_EMULATOR_OPTS,
					pubsubFlags,
					[
						process.env.JAVA_OPTS,
						process.env.JAVA_TOOL_OPTIONS,
						process.env.JDK_JAVA_OPTIONS,
						process.env._JAVA_OPTIONS,
					],
				);
				if (
					mergedPubsub !== undefined &&
					mergedPubsub !== process.env.CLOUD_PUBSUB_EMULATOR_OPTS?.trim()
				) {
					env.CLOUD_PUBSUB_EMULATOR_OPTS = mergedPubsub;
				}
			}

			const written = checkouts.get(app.root)?.functionsEnv;
			if (
				app.egressEnv &&
				written &&
				functionsEgressChanged(written, app.egressEnv)
			) {
				rewriteFunctionsEnv(app.root, app.egressEnv);
			}

			return env;
		},

		secretScopes: ({ selectedApps, root, defaults }) => {
			if (defaults === false) return [];
			if (
				!options.functionsEnv?.secrets ||
				!selectedApps.includes(FIREBASE_APP)
			) {
				return [];
			}
			const effectiveRoot = root ?? checkouts.lastRoot;
			if (!effectiveRoot || !functionsSelected(effectiveRoot)) return [];

			const fromFile = readInfisicalProjectId(effectiveRoot);
			const scope =
				fromFile && defaults === undefined
					? (fillScopeProjectId(
							options.functionsEnv.secrets,
							fromFile,
						) as SecretsScopeInput)
					: options.functionsEnv.secrets;
			return [scope];
		},

		onAppReady: async (app) => {
			if (app.name !== FIREBASE_APP) return;
			const checkout = checkouts.of(app.root);
			if (checkout.functionsLoadFailure !== undefined) {
				const detail = checkout.functionsLoadFailure;
				checkout.functionsLoadFailure = undefined;
				checkout.earlyPubsub?.abort();
				checkout.earlyPubsub = undefined;
				throw new Error(
					`Firebase Functions failed to load (${detail}). Fix the error and run \`${cliName()} restart ${FIREBASE_APP}\` (see \`${cliName()} logs ${FIREBASE_APP}\`).`,
				);
			}
			const watching = app.watch !== false && functionsSelected(app.root);
			warnUnreloadable(app.root, watching);
			if (watching) watchCheckoutFunctions(app);
			const state = checkouts.configOf(app.root);
			if (
				!options.pubsubTopics?.length ||
				!state ||
				!state.selected.includes("pubsub")
			) {
				return;
			}

			const early = checkout.earlyPubsub;
			checkout.earlyPubsub = undefined;
			if (early) {
				const onAbort = () => early.abort();
				app.signal?.addEventListener("abort", onAbort, { once: true });
				if (app.signal?.aborted) early.abort();
				try {
					await early.promise;
					app.signal?.throwIfAborted();
					return;
				} catch {
					app.signal?.throwIfAborted();
					// Fall back to a fresh pass once the full suite is ready.
				} finally {
					app.signal?.removeEventListener("abort", onAbort);
				}
			}

			const { ports } = resolveSuitePorts(
				app.root,
				state.project.raw,
				state.selected,
				app.ports[FIREBASE_APP],
			);
			const pubsubPort = ports.port.pubsub;
			const pubsubHost = ports.host.pubsub ?? "127.0.0.1";
			if (pubsubPort === undefined) return;

			await ensurePubsubTopics({
				host: pubsubHost,
				port: pubsubPort,
				projectId: state.resolvedProjectId,
				topics: options.pubsubTopics,
				signal: app.signal,
			});
		},

		async beforeApp(app, ctx, hookOptions) {
			if (app !== FIREBASE_APP) return;
			if (ctx.selectedApps && !ctx.selectedApps.includes(FIREBASE_APP)) {
				return;
			}
			const checkout = checkouts.of(ctx.root);
			checkout.functionsLoadFailure = undefined;
			checkout.earlyPubsub?.abort();
			checkout.earlyPubsub = undefined;

			const dir = tmpDirOf(ctx.root);
			const projectId = checkouts.configOf(ctx.root)?.resolvedProjectId;
			if (hookOptions?.respawn) {
				removeStaleHubLocators(dir, { projectId });
				return;
			}

			mkdirSync(dir, { recursive: true });
			await markFirebaseTempDir(dir, ctx.root);
			if (shouldIsolateCredentials(ctx.root)) {
				mkdirSync(emulatorCloudSdkDir(dir), { recursive: true });
			}
			removeStaleHubLocators(dir, { projectId });
			const externalLink = checkouts.configOf(ctx.root)?.externalProjectLink;
			if (externalLink) {
				ensureProjectLink(externalLink.link, externalLink.target);
			}
			await ensureCheckoutLink(ctx.root);

			if (!functionsSelected(ctx.root)) return;

			// First: a build that empties its output folder takes the `.env`.
			if (options.functionsBuild) {
				checkout.buildExec = ctx.exec;
				const outputDir = functionsOutputDir(ctx.root);
				const stampPath = functionsBuildStampPath(ctx.root);
				const fingerprint = computeFunctionsBuildFingerprint({
					build: options.functionsBuild,
					watchDir: resolve(ctx.root, options.functionsBuild.cwd ?? "."),
					outputDir,
				});
				const stamp = fingerprint
					? readFunctionsBuildStamp(stampPath)
					: undefined;
				const unchanged =
					fingerprint !== undefined &&
					stamp?.fingerprint === fingerprint &&
					stamp.outputDir === outputDir &&
					hasFunctionsBuildOutput(outputDir);
				if (!unchanged) {
					await buildFunctions(
						ctx.exec,
						options.functionsBuild,
						options.functionsBuild.command,
						ctx.signal,
					);
					if (fingerprint) {
						writeFunctionsBuildStamp(stampPath, { fingerprint, outputDir });
					}
				}
			}

			const fnEnv = options.functionsEnv;
			if (!fnEnv) return;

			const targetPath = functionsEnvPaths(ctx.root)?.abs;
			if (!targetPath) return;

			const secretDefaults = functionsSecretDefaults(
				ctx.root,
				ctx.secrets,
				checkouts.configOf(ctx.root)?.configSecrets,
			);
			const values = await loadFunctionsEnvValues(fnEnv, ctx, secretDefaults);

			// One file per checkout and one writer per path: what this checkout
			// wrote before, and another's file at this path, are restored first.
			for (const other of checkouts.all()) {
				const written = other.functionsEnv;
				if (!written) continue;
				if (other !== checkout && written.handle.path !== targetPath) {
					continue;
				}
				written.handle.restore();
				other.functionsEnv = undefined;
			}
			checkout.functionsEnv = writeRunFunctionsEnv(
				targetPath,
				values,
				functionsEgressEnv(ctx.egressEnv?.(FIREBASE_APP) ?? {}),
				{
					exclude: fnEnv.exclude,
					isolateCredentials: shouldIsolateCredentials(ctx.root),
					backupDir: projectStateFilePath(
						ctx.root,
						"firebase-functions-env-backup",
					),
				},
			);
		},

		hooks: {
			async afterServersStop(ctx) {
				checkouts.endRun(ctx.root, (written) =>
					endRunFunctionsEnv(written, options.functionsEnv),
				);
			},

			onCapture(event, ctx) {
				if (event.app !== FIREBASE_APP) return;
				if (event.name === "firebasePubsubReady") {
					startEarlyPubsub(ctx.root, toPortMap(ctx.ports)[FIREBASE_APP]);
					return;
				}
				if (event.name === "firebaseFunctionsLoaded") {
					checkouts.of(ctx.root).functionsLoadFailure = undefined;
					return;
				}
				if (event.name === "firebaseFunctionsLoadFailed") {
					checkouts.of(ctx.root).functionsLoadFailure = event.value;
					console.warn(
						formatWarn(
							`Firebase Functions failed to load (${event.value}). Check \`${cliName()} logs ${FIREBASE_APP}\`.`,
						),
					);
					return;
				}
				if (event.name === "firebaseDiscoveryTimeout") {
					console.warn(formatWarn(functionsDiscoveryHint()));
					return;
				}
				if (event.name !== "firebaseOom") return;
				const hint = resolvedJavaHeapPlan
					? `Raise firebase({ javaHeap }) above ${describeJavaHeap(resolvedJavaHeapPlan)}`
					: 'Set firebase({ javaHeap: "auto" }) in dev.config.ts';
				console.warn(
					formatWarn(
						`Firebase emulator ran out of JVM heap (${event.value}). ${hint}.`,
					),
				);
			},
		},

		bannerHint: (app) => {
			if (app.name !== FIREBASE_APP) return undefined;
			const selected = checkouts.configOf(app.root)?.selected ?? [];
			const inspector = inspectorOf(app.root, app.port);
			const hints = [
				...(selected.length > 0 ? [selected.join(", ")] : []),
				...(inspector ? [`inspector ${inspector.address}`] : []),
			];
			return hints.length > 0 ? hints.join("; ") : undefined;
		},

		get setupChecks() {
			const workers = functionsWorkersCheck({
				appName: FIREBASE_APP,
				inspecting: () =>
					options.inspectFunctions !== undefined &&
					options.inspectFunctions !== false,
			});
			return [
				...firebaseChecks({
					project: projectOf,
					workdir: workdirOf,
					cliDir: options.cliDir,
					emulators: selectedOf,
					dataDir: (root: string) => {
						if (!dataDir) return undefined;
						const isExternal =
							checkouts.configOf(root)?.external ??
							usesExternalProjectState(root);
						if (isExternal || isAbsolute(dataDir)) return undefined;
						return normalize(join(workdirOption ?? ".", dataDir));
					},
					...(options.functionsEnv
						? {
								functionsEnvPath: (root: string) =>
									functionsEnvPaths(root)?.rel,
							}
						: {}),
					configFile,
					root: checkouts.lastRoot,
					appName: FIREBASE_APP,
					...(options.functionsBuild?.watch
						? {
								functionsBuildWatch: {
									field: "functionsBuild.watch.paths",
									paths: options.functionsBuild.watch.paths,
									cwd: options.functionsBuild.cwd,
									base: "functionsBuild.cwd",
								},
							}
						: {}),
				}),
				workers,
			];
		},

		describe: (ctx) => {
			if (!isActiveForProfile(ctx.activeApps)) return {};
			const state = checkouts.configOf(ctx.root);
			const url = (ctx.urls as Record<string, string>)[FIREBASE_APP];
			const rows: Record<string, string> = {};
			if (url && state && uiEnabled(state.project.raw)) {
				rows["Firebase Emulator UI"] = url;
			}
			const port = (ctx.ports as Record<string, number>)[FIREBASE_APP];
			const inspector = inspectorOf(ctx.root, port);
			if (inspector) rows[FUNCTIONS_INSPECTOR_LABEL] = inspector.address;
			return rows;
		},

		// A run without the `firebase` app publishes no emulator hosts, so
		// `runs.json` holds no dead endpoints for linked checkouts.
		exportEnv: (ctx) => {
			const state = checkouts.configOf(ctx.root);
			if (!state) return undefined;
			if (!ctx.selectedApps?.includes(FIREBASE_APP)) return undefined;

			return {
				...buildEmulatorEnv(
					ctx.root,
					state.project.raw,
					state.selected,
					state.resolvedProjectId,
					(ctx.ports as Record<string, number>)[FIREBASE_APP],
				),
				// Unlike `appEnv`, without `METADATA_SERVER_DETECTION`.
				...credentialIsolation(ctx.root),
			};
		},
	};
}
