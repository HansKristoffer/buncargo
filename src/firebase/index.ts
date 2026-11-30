import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir, totalmem } from "node:os";
import {
	delimiter,
	dirname,
	join,
	normalize,
	relative,
	resolve,
	sep,
} from "node:path";
import { stripVTControlCharacters } from "node:util";
import { isRecord, safeJsonParse, toError } from "hanzio";
import { childProcessEnv } from "../core/child-env";
import { publicEnvCopies } from "../core/integration-cli";
import { findMonorepoRoot } from "../core/ports";
import { watchApp } from "../core/process/app-watch";
import { isProcessAlive } from "../core/process/lifecycle";
import {
	FIREBASE_CONFIG_PATH_ENV,
	urlHostOverride,
} from "../core/runtime-flags";
import {
	fillScopeProjectId,
	readInfisicalProjectId,
} from "../core/secrets/project-config";
import {
	missingKeys,
	requiredSecretKeys,
	resolveScopes,
} from "../core/secrets/scope";
import { shellQuote } from "../core/shell-quote";
import { projectStateFilePath } from "../core/state-paths";
import { formatWarn } from "../core/style";
import { lookupOnPath } from "../core/tool-binary";
import { workspaceId } from "../core/workspace-identity";
import type {
	AppConfig,
	AppMilestone,
	AppStopAgain,
	BuncargoIntegration,
	EnvValues,
	ExecOptions,
	ExecResult,
	HookContext,
	IntegrationAppReadyContext,
	IntegrationConfig,
	SecretsScopeInput,
	ServiceConfig,
} from "../types";
import { firebaseChecks } from "./checks";
import { firebaseCli } from "./cli";
import {
	anchorListenHost,
	anchorPort,
	emulatorEnv,
	emulatorPorts,
	FIREBASE_PUBLIC_ENV,
	type FirebaseEmulator,
	firebaseWebConfig,
	generatedFirebaseConfig,
	inspectorAddress,
	inspectorBasePort,
	nodeCodebaseCount,
	selectEmulators,
	suiteListenHost,
	suitePorts,
	uiEnabled,
	unselectedEmulatorEnv,
} from "./emulators";
import {
	type FunctionsEnvHandle,
	functionsEgressEnv,
	renderFunctionsEnvFile,
	resolveFunctionsSourceDir,
	writeFunctionsEnvFile,
} from "./functions-env";
import {
	emulatorCloudSdkDir,
	hasHeapFlag,
	isBrokenJavaHome,
	mergeHeapFlag,
	resolveJavaHeap,
	setsJavaHeap,
} from "./jvm";
import {
	renderJavaShim,
	renderNodeShim,
	renderNpmShim,
	shimDir,
	shimRoot,
	writeShim,
} from "./path-shims";
import {
	FIREBASE_CONFIG_FILE,
	FIREBASE_GENERATED_CONFIG_FILE,
	type FirebaseProject,
	readFirebaseProject,
} from "./project";
import { ensurePubsubTopics } from "./pubsub";
import { FunctionsReloadTracker } from "./reload-tracker";
import { registerFirebaseTempDir } from "./temp-dirs";
import {
	ensureProjectLink,
	type FunctionsWatchPlan,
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

/** Options for rendering a Cloud Functions `.env` file before emulators start. */
export interface FirebaseFunctionsEnvOptions {
	/**
	 * Output path relative to the Firebase workdir. Default:
	 * `<functions.source>/.env` (read from `firebase.json`, falling back to
	 * `functions/.env`).
	 */
	path?: string;
	/** Infisical scope (or layered scopes) to fetch and render into `.env`. */
	secrets?: SecretsScopeInput;
	/**
	 * Extra static or computed values merged on top of fetched secrets.
	 * Firebase reserved keys and `exclude` patterns are still stripped.
	 */
	values?:
		| EnvValues
		| ((
				ctx: HookContext<
					Record<string, ServiceConfig>,
					Record<string, AppConfig>
				>,
		  ) => EnvValues);
	/** Exact key names or glob patterns (`*`, `?`) stripped from the file (e.g. `FB_PRIVATE_KEY_*`). */
	exclude?: readonly string[];
	/** Keep the generated `.env` on disk after stop (default: `false`, removes or restores backup). */
	keepOnExit?: boolean;
}

/** A command, as a shell line or an argv. */
type Command = string | readonly string[];

/** How the Cloud Functions bundle the emulator loads gets built. */
export interface FirebaseFunctionsBuildOptions {
	/**
	 * Builds `functions.source` (`"pnpm exec nx build functions"`). Run from
	 * `cwd` with the run's shared env before the Functions emulator starts,
	 * and before `functionsEnv` writes the `.env`, since a build that empties
	 * its output folder would take the `.env` with it. A failure stops the
	 * run.
	 */
	command: Command;
	/** Directory to run it in, relative to the checkout root. Default: the root. */
	cwd?: string;
	/** Extra variables for the build (`{ NX_DAEMON: "false" }`). */
	env?: Readonly<Record<string, string>>;
	/**
	 * Build again when these change, while the emulator runs (it reloads the
	 * bundle itself). The `.env` is written again after each build.
	 */
	watch?: {
		/** Paths relative to `cwd`, watched recursively. */
		paths: readonly string[];
		/** Globs relative to `cwd` that never trigger a build. */
		ignore?: readonly string[];
		/** Quiet time before a build starts. Default: 50 */
		debounceMs?: number;
		/**
		 * The rebuild, when it differs from the first build: one that keeps
		 * its output folder (`--deleteOutputPath=false`) never leaves the
		 * emulator without its bundle. Default: `command`.
		 */
		command?: Command;
	};
}

export interface FirebaseIntegrationOptions {
	/** The directory holding `firebase.json`, relative to the monorepo root. Default: the root */
	workdir?: string;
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
	 * a `java` first on the `firebase` app's `PATH`. `"auto"` uses half of
	 * system RAM in GiB (floored, clamped to `1g..8g`); or pass an explicit size
	 * like `"6g"`. A `-Xmx` in `JAVA_TOOL_OPTIONS`, `JDK_JAVA_OPTIONS` or
	 * `_JAVA_OPTIONS` wins.
	 */
	javaHeap?: "auto" | (string & {});
	/**
	 * Clear `GOOGLE_APPLICATION_CREDENTIALS` and point `CLOUDSDK_CONFIG` at an
	 * empty directory inside the emulator temp dir for the `firebase` app,
	 * sibling apps, and exported link env, so developer `gcloud` / ADC
	 * credentials never leak into local demo emulators.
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

/**
 * The steps of an emulator start `restart firebase --wait` reports, from
 * firebase-tools' own lines (13.x: `emulator/controller.js`,
 * `emulator/functionsEmulator.js`). The function count is the length of the
 * "Loaded functions definitions" list, printed again after each reload. The
 * function lines also feed the checkout's {@link FunctionsReloadTracker}
 * (one scanner per process calls `text` once per line), which tells the
 * reload that read a rebuilt bundle: "functions reloaded", what
 * `wait --app=firebase --step="functions reloaded"` waits for.
 */
function firebaseMilestones(
	tracker: FunctionsReloadTracker,
): readonly AppMilestone[] {
	return [
		{
			pattern: /emulators: Starting emulators: (.+)$/,
			text: (match) => `starting emulators: ${match[1]?.trim()}`,
		},
		{
			pattern: /functions: Watching ".+" for Cloud Functions/,
			text: () => {
				tracker.firstLoadStarted();
				return "loading functions";
			},
		},
		{
			pattern: /functions: Loaded functions definitions from source: ?(.*)$/,
			text: (match) => {
				const names = (match[1] ?? "")
					.replace(/\.\s*$/, "")
					.split(",")
					.map((name) => name.trim())
					.filter(Boolean);
				tracker.loaded(names.length);
				return `functions loaded: ${names.length}`;
			},
		},
		{
			pattern: /functions: Failed to load function definition from source/,
			text: () => {
				tracker.failed();
				return "functions failed to load (see buncargo logs firebase)";
			},
			failed: true,
		},
		{
			// 15.x, when a reload after a change throws outside the discovery.
			pattern: /functions: Failed to reload triggers: ?(.*)$/,
			text: (match) => {
				tracker.failed();
				return `functions failed to reload: ${match[1]?.trim()}`;
			},
			failed: true,
		},
	];
}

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

/**
 * Longest Unix domain socket the Functions emulator creates inside `TMPDIR`,
 * and macOS's `sockaddr_un.sun_path` limit (103 bytes + NUL).
 */
const MAX_UNIX_SOCKET_BYTES = 103;
const FUNCTIONS_SOCKET_RESERVE = `/fire_emu_${"0".repeat(16)}.sock`.length;

/**
 * The suite's temp dir, one per checkout (see `appEnv`). Short, under the
 * system's: the Functions emulator puts a Unix socket here, and a socket path
 * past 103 bytes (macOS) is cut off, which a deep worktree's root or a long
 * sandbox `TMPDIR` would do. Falls back to `/tmp` when `tmpdir()` leaves no
 * room for the socket name.
 */
export function emulatorTmpDir(root: string): string {
	const folder = emulatorTmpFolder(root);
	const preferred = join(tmpdir(), folder);
	const preferredBytes =
		Buffer.byteLength(preferred) + FUNCTIONS_SOCKET_RESERVE;
	if (preferredBytes <= MAX_UNIX_SOCKET_BYTES || process.platform === "win32") {
		return preferred;
	}
	return join("/tmp", folder);
}

/** The name of the suite's temp dir (see {@link emulatorTmpDir}). */
function emulatorTmpFolder(root: string): string {
	return `bcfb-${workspaceId(root).slice(0, 8)}`;
}

/**
 * Where the link standing in for the project directory may go, preferred
 * first (see `planFunctionsWatch`): the suite's temp dir, then `/tmp` for a
 * `TMPDIR` under a hidden folder.
 */
function projectLinkDirs(root: string): string[] {
	// None on Windows: a symlink needs Developer Mode there, and the command
	// reads the link's path as a POSIX `"$VAR"`, which cmd.exe never expands.
	if (process.platform === "win32") return [];
	const preferred = emulatorTmpDir(root);
	const fallback = join("/tmp", emulatorTmpFolder(root));
	return preferred === fallback ? [preferred] : [preferred, fallback];
}

/** Every `functions.source` of `firebase.json` (one object or codebases). */
function functionsSources(raw: Readonly<Record<string, unknown>>): string[] {
	const entries = Array.isArray(raw.functions)
		? raw.functions
		: [raw.functions];
	const sources = entries.flatMap((entry) =>
		isRecord(entry) && typeof entry.source === "string" && entry.source.trim()
			? [entry.source.trim()]
			: [],
	);
	return sources.length > 0 ? sources : [resolveFunctionsSourceDir(raw)];
}

/**
 * A hub locator whose suite is gone. A suite removes its own on a clean
 * stop; one killed after the stop grace leaves it naming a pid that no
 * longer runs, and the next suite in the checkout reads it as a hub already
 * running. One without a pid cannot be checked and is left to the CLI.
 */
export function isStaleHubLocator(
	content: string,
	isAlive: (pid: number) => boolean,
): boolean {
	const parsed = safeJsonParse(content);
	const pid = parsed.ok && isRecord(parsed.data) ? parsed.data.pid : undefined;
	const known = typeof pid === "number" && Number.isInteger(pid) && pid > 0;
	return known && !isAlive(pid);
}

/**
 * Remove the checkout's stale `hub-<project id>.json` before its suite
 * starts: on every spawn, since a suite forced out by its second SIGTERM
 * (`stopAgain`) leaves its own behind and `restart firebase` spawns again.
 */
function removeStaleHubLocators(dir: string): void {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return;
	}
	for (const name of names) {
		if (!/^hub-.+\.json$/.test(name)) continue;
		const path = join(dir, name);
		try {
			const content = readFileSync(path, "utf8");
			if (isStaleHubLocator(content, isProcessAlive)) {
				rmSync(path, { force: true });
			}
		} catch {
			// Gone already, or unreadable: the CLI reports what it makes of it.
		}
	}
}

/** A Functions `.env` this run wrote, and what it was rendered from. */
interface WrittenFunctionsEnv {
	readonly handle: FunctionsEnvHandle;
	readonly values: EnvValues;
	readonly isolateCredentials: boolean;
	/** The egress variables in the file now, compared when the app respawns. */
	egressEnv: Readonly<Record<string, string>>;
}

/** Same keys and values. */
function sameEnv(
	a: Readonly<Record<string, string>>,
	b: Readonly<Record<string, string>>,
): boolean {
	const keys = Object.keys(a);
	return (
		keys.length === Object.keys(b).length &&
		keys.every((key) => a[key] === b[key])
	);
}

/** How a command reads in a message. */
function commandLabel(command: Command): string {
	return typeof command === "string" ? command : command.join(" ");
}

/** How a rebuild failed, in one line. */
function buildFailure(error: unknown): string {
	if (!(error instanceof FunctionsBuildFailed)) return toError(error).message;
	const said = error.lastLine ? `: ${error.lastLine}` : "";
	return `exited with ${error.exitCode}${said}`;
}

/** The last line naming an error, else the last line, without colour codes. */
export function summaryLine(lines: readonly string[]): string | undefined {
	const plain = lines
		.map((line) => stripVTControlCharacters(line).trim())
		.filter(Boolean);
	return plain.findLast((line) => /\berror\b/i.test(line)) ?? plain.at(-1);
}

/** A functions build that exited non-zero; the message ends with its output's tail. */
class FunctionsBuildFailed extends Error {
	readonly exitCode: number;
	/**
	 * For a one-line step: the last line it printed that names an error,
	 * else its last line. Build tools end on a hint (Nx: "run the command
	 * with --verbose"), with the error a few lines up.
	 */
	readonly lastLine: string | undefined;

	constructor(command: Command, result: ExecResult) {
		const output = `${result.stdout}\n${result.stderr}`.trim();
		const lines = output.split("\n");
		const tail = lines.slice(-20).join("\n");
		const failed = `The functions build (\`${commandLabel(command)}\`) exited with ${result.exitCode}. Fix the build, or run it yourself to see all of its output.`;
		super(tail ? `${failed}\n${tail}` : failed);
		this.exitCode = result.exitCode;
		this.lastLine = output ? summaryLine(lines) : undefined;
	}
}

/**
 * The `PATH` that puts the suite's shims first (see `path-shims.ts`): `node`
 * and `npm` when the guard covers the app, `java` when `heap` is set.
 * `undefined` when none applies or there is no `sh`; `java` tells whether
 * that shim is in.
 */
function firebaseShimPath(
	tmpDir: string,
	egressEnv: Readonly<Record<string, string>> | undefined,
	heap: string | undefined,
	basePath: string | undefined,
): { path: string; java: boolean } | undefined {
	if (process.platform === "win32") return undefined;
	// Without the shims' own directories: a buncargo started from a process
	// that has one first would find a shim and exec it forever.
	const root = shimRoot(tmpDir);
	const path = (basePath ?? "")
		.split(delimiter)
		.filter(
			(entry) => entry && entry !== root && !entry.startsWith(`${root}${sep}`),
		)
		.join(delimiter);
	const dirs: string[] = [];

	if (egressEnv) {
		const guardDir = shimDir(tmpDir, "guard");
		const realNode = lookupOnPath("node", { PATH: path });
		if (realNode)
			writeShim(guardDir, "node", renderNodeShim(realNode, egressEnv));
		// The URL the guard's own variables point at, as the shim compares it.
		const proxyUrl = egressEnv.HTTPS_PROXY;
		const realNpm = proxyUrl && lookupOnPath("npm", { PATH: path });
		if (proxyUrl && realNpm) {
			writeShim(guardDir, "npm", renderNpmShim(realNpm, proxyUrl));
		}
		if (realNode || realNpm) dirs.push(guardDir);
	}

	const realJava = heap && lookupOnPath("java", { PATH: path });
	if (heap && realJava) {
		const jvmDir = shimDir(tmpDir, "jvm");
		writeShim(jvmDir, "java", renderJavaShim(realJava, heap));
		dirs.push(jvmDir);
	}

	if (dirs.length === 0) return undefined;
	return {
		path: [...dirs, path].filter(Boolean).join(delimiter),
		java: Boolean(realJava),
	};
}

interface FirebaseRootState {
	readonly project: FirebaseProject;
	readonly selected: FirebaseEmulator[];
	readonly resolvedProjectId: string;
	readonly configSecrets: SecretsScopeInput | false | undefined;
	readonly tmpDir: string;
	/**
	 * `inspectFunctions`' base port, set when the integration's own
	 * `firebase` app was started with the flag and claims the port.
	 */
	readonly inspectorBase?: number;
	/** How the Functions emulator's watcher sees the source; with `functions` only. */
	readonly watchPlan: FunctionsWatchPlan | undefined;
}

export function firebase(
	options: FirebaseIntegrationOptions = {},
): BuncargoIntegration<{
	apps: typeof FIREBASE_APP;
	options: { firebase: FirebaseIntegrationOptions };
}> {
	const workdirOption = options.workdir;
	const configFile = options.configFile ?? FIREBASE_CONFIG_FILE;
	const stopAgainAfterMs = options.stopAgainAfterMs;
	// firebase-tools ignores a signal within 100 ms of the last one.
	if (
		stopAgainAfterMs !== undefined &&
		stopAgainAfterMs !== false &&
		!(Number.isFinite(stopAgainAfterMs) && stopAgainAfterMs >= 100)
	) {
		throw new Error(
			`firebase({ stopAgainAfterMs: ${stopAgainAfterMs} }) must be 100 or more (firebase-tools ignores a signal within 100 ms of the last), or false to let the suite wait for its functions.`,
		);
	}
	const resolvedJavaHeap = resolveJavaHeap(options.javaHeap, totalmem());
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

	// Keyed by checkout root so sharing one `firebase()` instance across
	// `withProfile()`, `withSuffix()`, or multiple checkouts never clobbers state.
	const stateByRoot = new Map<string, FirebaseRootState>();
	const activeFunctionsEnvByPath = new Map<string, WrittenFunctionsEnv>();
	// What runs a functions build after startup (`functionsBuild.watch`): the
	// `beforeServers` context of the checkout's run.
	const buildExecByRoot = new Map<
		string,
		HookContext<
			Record<string, ServiceConfig>,
			Record<string, AppConfig>
		>["exec"]
	>();
	// The reload after a watch rebuild, told apart from those of the bundle
	// the build was still writing (see `reload-tracker.ts`).
	const reloadTrackers = new Map<string, FunctionsReloadTracker>();
	// A rebuild that restarted the suite (`reloadProblem`): its new process
	// reports the reload, from its first load.
	const restartedAfterRebuild = new Map<string, string>();
	const reloadTrackerOf = (root: string): FunctionsReloadTracker => {
		let tracker = reloadTrackers.get(root);
		if (!tracker) {
			tracker = new FunctionsReloadTracker();
			reloadTrackers.set(root, tracker);
		}
		return tracker;
	};
	let lastRoot: string | undefined;

	const projectOf = (root: string): FirebaseProject => {
		const existing = stateByRoot.get(root);
		if (existing) return existing.project;
		return readFirebaseProject(workdirOf(root), configFile);
	};

	const stateOf = (root: string): FirebaseRootState | undefined =>
		stateByRoot.get(root) ?? (lastRoot ? stateByRoot.get(lastRoot) : undefined);

	const shouldIsolateCredentials = (root?: string) => {
		const state = root
			? stateOf(root)
			: lastRoot
				? stateOf(lastRoot)
				: undefined;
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

	const functionsEnvTargetRel = (root: string): string | undefined => {
		const fnEnv = options.functionsEnv;
		if (!fnEnv) return undefined;
		const currentProject = projectOf(root);
		return (
			fnEnv.path ??
			join(
				dirname(configFile),
				resolveFunctionsSourceDir(currentProject.raw),
				".env",
			)
		);
	};

	const functionsEnvRelPath = (root: string): string | undefined => {
		const targetRel = functionsEnvTargetRel(root);
		return targetRel
			? normalize(join(workdirOption ?? ".", targetRel))
			: undefined;
	};

	const functionsEnvAbsPath = (root: string): string | undefined => {
		const targetRel = functionsEnvTargetRel(root);
		return targetRel ? resolve(workdirOf(root), targetRel) : undefined;
	};

	const tmpDirOf = (root: string): string =>
		stateByRoot.get(root)?.tmpDir ?? emulatorTmpDir(root);

	// Checkouts whose link to the project could not be made, and why.
	const linkProblemByRoot = new Map<string, string>();
	// What a start warning says buncargo does when the emulator cannot reload.
	const reloadFallback = {
		persists: dataDir !== undefined,
		rebuilds: options.functionsBuild?.watch !== undefined,
	};

	/**
	 * `--config` for a checkout under a hidden folder: the config through the
	 * link, made (or kept) here on every spawn; else the config itself, with
	 * a warning. `undefined` when no link is planned.
	 */
	const linkedConfigPath = (root: string): string | undefined => {
		const plan = stateOf(root)?.watchPlan;
		if (plan?.kind !== "link") return undefined;
		try {
			ensureProjectLink(plan.link, plan.projectDir);
			void registerFirebaseTempDir(dirname(plan.link), root);
			linkProblemByRoot.delete(root);
			return join(plan.link, FIREBASE_GENERATED_CONFIG_FILE);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!linkProblemByRoot.has(root)) {
				const reason = `the link to the project at ${plan.link} could not be made (${message})`;
				linkProblemByRoot.set(root, reason);
				console.warn(formatWarn(reloadWarning(reason, reloadFallback)));
			}
			return join(plan.projectDir, FIREBASE_GENERATED_CONFIG_FILE);
		}
	};

	// Checkouts already warned that no link helps; once per run, not per restart.
	const warnedUnfixable = new Set<string>();

	/** Say once, as the suite is first ready, that rebuilds will not reload. */
	const warnUnreloadable = (root: string, watching: boolean) => {
		const plan = stateOf(root)?.watchPlan;
		if (plan?.kind !== "unfixable" || warnedUnfixable.has(root)) return;
		warnedUnfixable.add(root);
		const how = {
			...reloadFallback,
			rebuilds: reloadFallback.rebuilds && watching,
		};
		console.warn(formatWarn(reloadWarning(plan.reason, how)));
	};

	/** Why the emulator will not reload this checkout's functions, if it will not. */
	const reloadProblem = (root: string): string | undefined => {
		const plan = stateOf(root)?.watchPlan;
		if (plan?.kind === "unfixable") return plan.reason;
		return linkProblemByRoot.get(root);
	};

	const buildEmulatorEnv = (
		raw: Record<string, unknown>,
		selected: readonly FirebaseEmulator[],
		projectId: string,
		offset: number,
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
				emulatorPorts(raw, selected, offset, { listenHost }),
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
						emulatorPorts(raw, selected, offset, {
							listenHost,
							wildcardHost: browserHost,
						}),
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

	const cleanupFunctionsEnv = (root?: string) => {
		if (root) buildExecByRoot.delete(root);
		else buildExecByRoot.clear();

		// A kept `.env` outlives the proxy: one pointing at its dead port would
		// break the next manual emulator start, and a deploy would upload it.
		if (options.functionsEnv?.keepOnExit) {
			for (const [path, written] of activeFunctionsEnvByPath) {
				const ofRoot = root === undefined || functionsEnvAbsPath(root) === path;
				if (!ofRoot) continue;
				activeFunctionsEnvByPath.delete(path);
				written.handle.rewrite(
					renderFunctionsEnvFile(written.values, {
						exclude: options.functionsEnv.exclude,
						isolateCredentials: written.isolateCredentials,
					}).content,
				);
			}
			return;
		}
		if (root) {
			const targetPath = functionsEnvAbsPath(root);
			if (targetPath) {
				const written = activeFunctionsEnvByPath.get(targetPath);
				if (written) {
					activeFunctionsEnvByPath.delete(targetPath);
					written.handle.restore();
				}
				return;
			}
		}
		for (const [path, written] of activeFunctionsEnvByPath) {
			activeFunctionsEnvByPath.delete(path);
			written.handle.restore();
		}
	};

	const renderFunctionsEnv = (
		root: string,
		values: EnvValues,
		egressEnv: Readonly<Record<string, string>>,
	) =>
		renderFunctionsEnvFile(values, {
			exclude: options.functionsEnv?.exclude,
			isolateCredentials: shouldIsolateCredentials(root),
			egressEnv,
		}).content;

	/**
	 * Write the checkout's Functions `.env` again from what it was rendered
	 * from: after a build emptied the folder, or with the proxy's new address.
	 */
	const rewriteFunctionsEnv = (
		root: string,
		egressEnv?: Readonly<Record<string, string>>,
	) => {
		const targetPath = functionsEnvAbsPath(root);
		const written = targetPath
			? activeFunctionsEnvByPath.get(targetPath)
			: undefined;
		if (!written) return;

		if (egressEnv) written.egressEnv = functionsEgressEnv(egressEnv);
		written.handle.rewrite(
			renderFunctionsEnv(root, written.values, written.egressEnv),
		);
	};

	const functionsSelected = (root: string) =>
		(
			stateOf(root)?.selected ??
			selectEmulators(projectOf(root).raw, options.emulators)
		).includes("functions");

	/**
	 * Where this checkout's shared worker inspector listens, from the
	 * `firebase` app's allocated port; undefined when `config` did not start
	 * the app with the flag.
	 */
	const inspectorOf = (
		root: string,
		appPort: number | undefined,
	): { port: number; address: string } | undefined => {
		const inspector = stateOf(root)?.inspectorBase;
		if (inspector === undefined) return undefined;
		const raw = projectOf(root).raw;
		const anchor = anchorPort(raw);
		const port = inspector + (appPort ?? anchor) - anchor;
		return { port, address: inspectorAddress(raw, port) };
	};

	/** Run the functions build, throwing with its output when it fails. */
	const buildFunctions = async (
		exec: HookContext<
			Record<string, ServiceConfig>,
			Record<string, AppConfig>
		>["exec"],
		command: Command,
		signal: AbortSignal | undefined,
	) => {
		const build = options.functionsBuild;
		if (!build) return;
		const execOptions: ExecOptions = {
			cwd: build.cwd,
			env: { ...build.env },
			throwOnError: false,
			...(signal ? { signal } : {}),
		};
		const result = await exec(command, execOptions);
		if (result.exitCode === 0) return;
		throw new FunctionsBuildFailed(command, result);
	};

	/**
	 * `functionsBuild.watch`: rebuild on change for as long as this emulator
	 * process runs (`signal`), one build at a time, a change during a build
	 * queueing one more. Each build is followed by the `.env`. Its start and
	 * end are steps of the `firebase` app (`app.step`), and so is the reload
	 * that read its output ("functions reloaded", {@link FunctionsReloadTracker}). Where the emulator
	 * cannot see the change (`reloadProblem`), a successful rebuild restarts
	 * the suite when its data is kept.
	 */
	const watchFunctions = (app: IntegrationAppReadyContext) => {
		const { root, signal } = app;
		const build = options.functionsBuild;
		const exec = buildExecByRoot.get(root);
		if (!build?.watch || !exec || !signal) return;
		const { step } = app;
		const tracker = reloadTrackerOf(root);
		signal.addEventListener("abort", () => tracker.cancel(), { once: true });
		const restartedFor = restartedAfterRebuild.get(root);
		restartedAfterRebuild.delete(root);
		if (restartedFor !== undefined && tracker.lastCount !== undefined) {
			step(
				`functions reloaded: ${tracker.lastCount} (${restartedFor}; the suite restarted)`,
			);
		}

		// The build's output, `.env` included, is written into the source
		// folder: watched, every build would start the next.
		const watchDir = resolve(root, build.cwd ?? ".");
		const output = relative(
			watchDir,
			resolve(
				workdirOf(root),
				dirname(configFile),
				resolveFunctionsSourceDir(projectOf(root).raw),
			),
		);
		const ignore = [...(build.watch.ignore ?? []), `${output}/**`];

		const watch = build.watch;
		const command = watch.command ?? build.command;
		let running: Promise<void> | undefined;
		// What changed during a build, built next.
		let queued: string | undefined;

		const runBuild = async (reason: string): Promise<void> => {
			const startedAt = Date.now();
			tracker.cancel();
			step(`functions rebuild started (${reason})`);
			try {
				await buildFunctions(exec, command, signal);
			} catch (error) {
				if (signal.aborted) return;
				step(`functions rebuild failed (${reason}): ${buildFailure(error)}`, {
					failed: true,
				});
				// The output's tail, which the one-line step leaves out.
				if (error instanceof FunctionsBuildFailed) {
					console.warn(formatWarn(error.message));
				}
				return;
			}
			rewriteFunctionsEnv(root);
			const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
			step(`functions rebuilt in ${seconds}s (${reason})`);

			if (reloadProblem(root) === undefined) {
				tracker.rebuilt((count) => {
					if (!signal.aborted) step(`functions reloaded: ${count} (${reason})`);
				});
				return;
			}
			if (dataDir === undefined) return;
			// A change during the build: its build restarts the suite, once,
			// with the final bundle. Restarting now would end this watch
			// (`signal`) and drop that change.
			if (queued !== undefined) return;
			restartedAfterRebuild.set(root, reason);
			try {
				const restarted = await app.restart(
					"functions rebuilt; its watcher cannot see this checkout",
				);
				if (!restarted) restartedAfterRebuild.delete(root);
			} catch (error) {
				restartedAfterRebuild.delete(root);
				// A respawn that fails ends this app, never the run.
				step(
					`firebase restart after the rebuild failed: ${toError(error).message}`,
					{
						failed: true,
					},
				);
			}
		};

		const rebuild = async (reason: string): Promise<void> => {
			if (running) {
				queued ??= reason;
				return;
			}
			running = runBuild(reason);
			await running;
			running = undefined;
			const next = queued;
			queued = undefined;
			if (next !== undefined && !signal.aborted) {
				await rebuild(`${next} during the last build`);
			}
		};

		watchApp({
			name: FIREBASE_APP,
			dir: watchDir,
			config: {
				paths: watch.paths,
				ignore,
				...(watch.debounceMs !== undefined
					? { debounceMs: watch.debounceMs }
					: {}),
			},
			signal,
			onChange: (reason) => void rebuild(reason),
		});
	};

	const defaultsForFunctionsSecrets = (
		root: string,
		overrideDefaults: SecretsScopeInput | false | undefined,
	): SecretsScopeInput | false | undefined => {
		const base =
			overrideDefaults !== undefined
				? overrideDefaults
				: stateOf(root)?.configSecrets;
		if (base === false) return false;
		if (base !== undefined) return base;
		const fromFile = readInfisicalProjectId(root);
		return fromFile ? { projectId: fromFile } : undefined;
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
			lastRoot = root;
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
			const watchPlan = selected.includes("functions")
				? planFunctionsWatch({
						projectDir: resolve(workdirOf(root), dirname(configFile)),
						sources: functionsSources(raw),
						linkDirs: projectLinkDirs(root),
						realpath: realpathOfExisting,
					})
				: undefined;
			stateByRoot.set(root, {
				project: read,
				selected,
				resolvedProjectId: projectId,
				configSecrets: config.secrets,
				tmpDir: emulatorTmpDir(root),
				inspectorBase: inspector,
				watchPlan,
			});
			const base = anchorPort(raw);

			// Every port moves by the offset the app's own port did.
			const offsetOf = (ports: Readonly<Record<string, number>>) =>
				(ports[FIREBASE_APP] ?? base) - base;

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

			const command = [
				shellQuote(firebaseCli.resolve([workdirOf(root), root])),
				"emulators:start",
				"--config",
				// Under a hidden folder, through the link `appEnv` makes.
				watchPlan?.kind === "link"
					? `"$${FIREBASE_CONFIG_PATH_ENV}"`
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
				...(dataDir
					? [
							"--import",
							shellQuote(dataDir),
							"--export-on-exit",
							shellQuote(dataDir),
						]
					: []),
			].join(" ");
			// firebase-tools 13 and 14 write no pid into the hub locator, so a
			// suite forced out by its second SIGTERM leaves one nothing can
			// tell from a live hub's, and the next suite warns of "multiple
			// instances". The temp dir is this checkout's alone and the suite
			// is about to start on its ports, so whatever locator is there is
			// the last suite's, as are the function workers' sockets, which no
			// suite removes. Here and not in `appEnv`, which `exec` and
			// `secrets` also call while a suite runs. One `rm` per spawn: a few
			// milliseconds against a suite start of seconds.
			const startCommand =
				process.platform === "win32"
					? command
					: // `find` with quoted patterns, never a shell glob: apps run under
						// `$SHELL`, and zsh aborts the whole line on a glob that matches
						// nothing (no sockets yet), so the CLI would never start.
						`find ${shellQuote(emulatorTmpDir(root))} -maxdepth 1 \\( -name ${shellQuote(`hub-${projectId}.json`)} -o -name 'fire_emu_*.sock' \\) -delete 2>/dev/null; exec ${command}`;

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
				milestones: firebaseMilestones(reloadTrackerOf(root)),
				captures: {
					firebaseOom: {
						pattern: /java\.lang\.OutOfMemoryError[^\r\n]*/,
						as: "event",
					},
					firebaseDiscoveryTimeout: {
						pattern: /Cannot determine backend specification[^\r\n]*/,
						as: "event",
					},
				},
			};

			const userEnv = config.env;

			return {
				...config,
				apps,
				generatedFiles: [
					...(config.generatedFiles ?? []),
					{
						path: normalize(
							join(workdirOption ?? ".", generatedConfigInWorkdir),
						),
						gitignore: true,
						render: (renderCtx) =>
							`${JSON.stringify(
								generatedFirebaseConfig(
									raw,
									selected,
									emulatorPorts(raw, selected, offsetOf(renderCtx.ports)),
									projectId,
									listenHost,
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
							raw,
							selected,
							projectId,
							offsetOf(ports as Record<string, number>),
						),
						...functionsDiscoveryEnv(selected, envCtx.env),
						...userEnv?.(ports, urls, envCtx),
					};
				},
			} as IntegrationConfig;
		},

		// The hub announces itself in `$TMPDIR/hub-<project id>.json`. With one
		// shared temp dir, two checkouts on the same project id read each
		// other's hub, so each gets its own. Demo projects also isolate Google
		// credentials across `firebase` and sibling apps, optional `javaHeap`
		// sets the emulators' `-Xmx`, and a broken `JAVA_HOME` is cleared for
		// `firebase`.
		appEnv: (app) => {
			if (!isActiveForProfile(app.activeApps)) return undefined;

			const tmpDir = tmpDirOf(app.root);
			const isolate = shouldIsolateCredentials(app.root);

			// No credentials to find: Google's auth library would only probe
			// the GCE metadata server, which the egress guard blocks and logs.
			const isolation: Record<string, string> = isolate
				? {
						GOOGLE_APPLICATION_CREDENTIALS: "",
						CLOUDSDK_CONFIG: emulatorCloudSdkDir(tmpDir),
						METADATA_SERVER_DETECTION: "none",
					}
				: {};

			if (app.name !== FIREBASE_APP) {
				return isolate ? isolation : undefined;
			}

			const env: Record<string, string> = {
				TMPDIR: tmpDir,
			};

			const inspector = inspectorOf(app.root, app.port);
			if (inspector) env[INSPECTOR_PORT_ENV] = String(inspector.port);

			if (isBrokenJavaHome(process.env.JAVA_HOME)) {
				env.JAVA_HOME = "";
			}

			const configPath = linkedConfigPath(app.root);
			if (configPath) env[FIREBASE_CONFIG_PATH_ENV] = configPath;

			Object.assign(env, isolation);

			// A heap the user's JVM options set already wins.
			const heap = setsJavaHeap(process.env) ? undefined : resolvedJavaHeap;
			// Built on every spawn: the place a respawn finds the proxy moved.
			// The app's own `PATH` beneath the shims: under `node: "project"`
			// the `node` shim wraps the chosen Node, and the CLI and its
			// function workers (`process.execPath`) run on it.
			const shims = firebaseShimPath(
				tmpDir,
				app.egressEnv,
				heap,
				app.path ?? childProcessEnv().PATH,
			);
			if (shims) env.PATH = shims.path;
			if (heap && !shims?.java) {
				// No `java` shim (Windows, or no `java` on PATH): the JVM
				// echoes this variable, but the heap still applies.
				env.JAVA_TOOL_OPTIONS = mergeHeapFlag(
					process.env.JAVA_TOOL_OPTIONS,
					heap,
				);
			}
			const javaHome = process.env.JAVA_HOME?.trim();
			if (
				heap &&
				javaHome &&
				!isBrokenJavaHome(javaHome) &&
				!hasHeapFlag(process.env.JAVA_OPTS)
			) {
				// The Pub/Sub emulator's launcher runs `$JAVA_HOME/bin/java`
				// when it is set, not the `java` shim, and passes these (after
				// `$JAVA_OPTS`) as arguments.
				env.CLOUD_PUBSUB_EMULATOR_OPTS = mergeHeapFlag(
					process.env.CLOUD_PUBSUB_EMULATOR_OPTS,
					heap,
				);
			}

			if (app.egressEnv) {
				const egress = functionsEgressEnv(app.egressEnv);
				const targetPath = functionsEnvAbsPath(app.root);
				const written = targetPath
					? activeFunctionsEnvByPath.get(targetPath)
					: undefined;
				if (written && !sameEnv(written.egressEnv, egress)) {
					rewriteFunctionsEnv(app.root, app.egressEnv);
				}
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
			const effectiveRoot = root ?? lastRoot;
			const selected = effectiveRoot
				? (stateOf(effectiveRoot)?.selected ??
					selectEmulators(projectOf(effectiveRoot).raw, options.emulators))
				: [];
			if (!selected.includes("functions")) return [];

			const fromFile = effectiveRoot
				? readInfisicalProjectId(effectiveRoot)
				: undefined;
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
			const watching = app.watch !== false && functionsSelected(app.root);
			warnUnreloadable(app.root, watching);
			if (watching) watchFunctions(app);
			const state = stateOf(app.root);
			if (
				!options.pubsubTopics?.length ||
				!state ||
				!state.selected.includes("pubsub")
			) {
				return;
			}

			const base = anchorPort(state.project.raw);
			const offset = (app.ports[FIREBASE_APP] ?? base) - base;
			const ports = emulatorPorts(state.project.raw, state.selected, offset);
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

		hooks: {
			async beforeServers(ctx) {
				if (ctx.selectedApps && !ctx.selectedApps.includes(FIREBASE_APP)) {
					return;
				}
				const dir = tmpDirOf(ctx.root);
				mkdirSync(dir, { recursive: true });
				await registerFirebaseTempDir(dir, ctx.root);
				if (shouldIsolateCredentials(ctx.root)) {
					mkdirSync(emulatorCloudSdkDir(dir), { recursive: true });
				}
				removeStaleHubLocators(dir);

				if (!functionsSelected(ctx.root)) return;

				// First: a build that empties its output folder takes the `.env`.
				if (options.functionsBuild) {
					buildExecByRoot.set(ctx.root, ctx.exec);
					await buildFunctions(
						ctx.exec,
						options.functionsBuild.command,
						ctx.signal,
					);
				}

				const fnEnv = options.functionsEnv;
				if (!fnEnv) return;

				const targetPath = functionsEnvAbsPath(ctx.root);
				if (!targetPath) return;

				const mergedValues: EnvValues = {};
				const secretDefaults = defaultsForFunctionsSecrets(
					ctx.root,
					ctx.secrets,
				);
				const required =
					fnEnv.secrets && secretDefaults !== false
						? requiredSecretKeys(fnEnv.secrets)
						: [];
				if (fnEnv.secrets && secretDefaults !== false) {
					const {
						describeSecretsError,
						fetchScopeSecrets,
						stopsTheRun,
						warnSecretsOnce,
					} = await import("../core/secrets/index");
					const scopes = resolveScopes(fnEnv.secrets, secretDefaults);
					const layers = await Promise.all(
						scopes.map(async (scope) => {
							try {
								// Use `fetchScopeSecrets` instead of `loadScopeSecrets` so keys
								// overridden in the developer's shell are kept in `functions/.env`
								// with the shell's value rather than dropped.
								return await fetchScopeSecrets(scope, { signal: ctx.signal });
							} catch (error) {
								ctx.signal?.throwIfAborted();
								if (stopsTheRun(error)) throw error;
								warnSecretsOnce(scope, describeSecretsError(error));
								return {};
							}
						}),
					);
					const fetchedSecrets: Record<string, string> = {};
					for (const layer of layers) Object.assign(fetchedSecrets, layer);
					for (const key of Object.keys(fetchedSecrets)) {
						const shellValue = process.env[key];
						mergedValues[key] =
							shellValue !== undefined ? shellValue : fetchedSecrets[key];
					}
					for (const key of required) {
						const shellValue = process.env[key];
						if (shellValue !== undefined) mergedValues[key] = shellValue;
					}
				}
				if (fnEnv.values) {
					const extra =
						typeof fnEnv.values === "function"
							? fnEnv.values(ctx)
							: fnEnv.values;
					Object.assign(mergedValues, extra);
				}
				if (required.length > 0) {
					const missing = missingKeys(
						required,
						Object.fromEntries(
							Object.entries(mergedValues)
								.filter(([, value]) => value !== undefined)
								.map(([key, value]) => [key, String(value)]),
						),
					);
					if (missing.length > 0) {
						throw new Error(
							`Required Firebase functionsEnv secrets are missing: ${missing.join(", ")}. Add them to Infisical or export them in your shell.`,
						);
					}
				}

				// The process that lists the functions gets this file and not the
				// emulator's environment: the guard has to be in it.
				const egressEnv = functionsEgressEnv(
					ctx.egressEnv?.(FIREBASE_APP) ?? {},
				);
				const content = renderFunctionsEnv(ctx.root, mergedValues, egressEnv);
				activeFunctionsEnvByPath.get(targetPath)?.handle.restore();
				const handle = writeFunctionsEnvFile(targetPath, content, {
					backupDir: projectStateFilePath(
						ctx.root,
						"firebase-functions-env-backup",
					),
				});
				activeFunctionsEnvByPath.set(targetPath, {
					handle,
					values: mergedValues,
					isolateCredentials: shouldIsolateCredentials(ctx.root),
					egressEnv,
				});
			},

			async afterServersStop(ctx) {
				cleanupFunctionsEnv(ctx?.root);
				// The next run of the checkout starts clean: it warns again, and
				// no reload of this run is reported in it.
				const roots = ctx?.root ? [ctx.root] : [...reloadTrackers.keys()];
				for (const tracker of roots.map((root) => reloadTrackers.get(root))) {
					tracker?.cancel();
				}
				for (const set of [
					warnedUnfixable,
					restartedAfterRebuild,
					linkProblemByRoot,
				]) {
					if (ctx?.root) set.delete(ctx.root);
					else set.clear();
				}
			},

			onCapture(event) {
				if (event.app !== FIREBASE_APP) return;
				if (event.name === "firebaseDiscoveryTimeout") {
					console.warn(formatWarn(functionsDiscoveryHint()));
					return;
				}
				if (event.name !== "firebaseOom") return;
				const hint = resolvedJavaHeap
					? `Raise firebase({ javaHeap }) above ${resolvedJavaHeap}`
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
			const selected = stateOf(app.root)?.selected ?? [];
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
					emulators: (root) =>
						stateByRoot.get(root)?.selected ??
						selectEmulators(projectOf(root).raw, options.emulators),
					dataDir: () =>
						dataDir && normalize(join(workdirOption ?? ".", dataDir)),
					...(options.functionsEnv
						? { functionsEnvPath: (root: string) => functionsEnvRelPath(root) }
						: {}),
					configFile,
					root: lastRoot,
					appName: FIREBASE_APP,
				}),
				workers,
			];
		},

		describe: (ctx) => {
			if (!isActiveForProfile(ctx.activeApps)) return {};
			const state = stateOf(ctx.root);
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

		// Only publish emulator hosts to linked checkouts when this run actually
		// starts or reuses the `firebase` app; a run without it leaves no dead
		// emulator endpoints in `runs.json`.
		exportEnv: (ctx) => {
			const state = stateOf(ctx.root);
			if (!state) return undefined;
			if (!ctx.selectedApps?.includes(FIREBASE_APP)) return undefined;

			const base = anchorPort(state.project.raw);
			const ports = ctx.ports as Record<string, number>;
			const offset = (ports[FIREBASE_APP] ?? base) - base;
			const isolation: Record<string, string> = shouldIsolateCredentials(
				ctx.root,
			)
				? {
						GOOGLE_APPLICATION_CREDENTIALS: "",
						CLOUDSDK_CONFIG: emulatorCloudSdkDir(tmpDirOf(ctx.root)),
					}
				: {};
			return {
				...buildEmulatorEnv(
					state.project.raw,
					state.selected,
					state.resolvedProjectId,
					offset,
				),
				...isolation,
			};
		},
	};
}
