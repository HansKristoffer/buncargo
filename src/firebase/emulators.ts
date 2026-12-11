/**
 * The emulator suite as `firebase-tools` lays it out: which emulators a
 * `firebase.json` starts, their base ports, and the env the CLI hands
 * processes it runs itself (`emulators:exec`). Pure, so the integration's
 * decisions are tested without the CLI.
 */

import { isAbsolute, posix } from "node:path";
import { isRecord, recordFromKeys } from "hanzio";
import { isLoopbackBind } from "../core/ports";
import { functionsCodebases, record } from "./project";

/** Emulators `emulators:start --only` can name. */
export type FirebaseEmulator =
	| "auth"
	| "firestore"
	| "database"
	| "storage"
	| "functions"
	| "pubsub"
	| "hosting"
	| "apphosting"
	| "dataconnect";

/** In the order `firebase-tools` lists them. */
export const FIREBASE_EMULATORS: readonly FirebaseEmulator[] = [
	"apphosting",
	"auth",
	"functions",
	"firestore",
	"database",
	"hosting",
	"pubsub",
	"storage",
	"dataconnect",
];

/**
 * The ports `firebase-tools` falls back to (`emulator/constants.js`), plus the
 * sockets it opens beside an emulator. Eventarc and Cloud Tasks only ever run
 * with the Functions emulator.
 */
export const FIREBASE_DEFAULT_PORTS = {
	ui: 4000,
	hub: 4400,
	logging: 4500,
	hosting: 5000,
	functions: 5001,
	apphosting: 5002,
	firestore: 8080,
	firestoreWebsocket: 9150,
	pubsub: 8085,
	database: 9000,
	auth: 9099,
	storage: 9199,
	eventarc: 9299,
	dataconnect: 9399,
	dataconnectPostgres: 5432,
	tasks: 9499,
} as const;

/** Served by the app `next dev` (or another dev server) already is. */
const APP_SERVING: readonly FirebaseEmulator[] = ["hosting", "apphosting"];

type Json = Record<string, unknown>;

function emulatorsBlock(raw: Json): Json {
	return record(raw.emulators);
}

function ownPort(value: unknown): number | undefined {
	const port = Number(value);
	return Number.isInteger(port) && port > 0 ? port : undefined;
}

function basePort(block: Json, key: string, fallback: number): number {
	return ownPort(record(block[key]).port) ?? fallback;
}

/**
 * The emulators `firebase emulators:start` would start for this config: each
 * product configured at the top level or under `emulators`. Hosting and App
 * Hosting are left out by default, because they serve the app buncargo
 * already runs.
 */
export function selectEmulators(
	raw: Json,
	only?: readonly FirebaseEmulator[],
): FirebaseEmulator[] {
	if (only) return FIREBASE_EMULATORS.filter((name) => only.includes(name));

	const block = emulatorsBlock(raw);
	return FIREBASE_EMULATORS.filter(
		(name) =>
			!APP_SERVING.includes(name) &&
			(raw[name] !== undefined || block[name] !== undefined),
	);
}

/** Whether the Emulator UI is on; `emulators.ui.enabled: false` turns it off. */
export function uiEnabled(raw: Json): boolean {
	return record(emulatorsBlock(raw).ui).enabled !== false;
}

/**
 * The port the integration's app is given: the Emulator UI, the one a person
 * opens, or the hub when the UI is off. Every other port moves by the same
 * offset.
 */
export function anchorPort(raw: Json): number {
	const block = emulatorsBlock(raw);
	return uiEnabled(raw)
		? basePort(block, "ui", FIREBASE_DEFAULT_PORTS.ui)
		: basePort(block, "hub", FIREBASE_DEFAULT_PORTS.hub);
}

/** Where each started emulator listens in this checkout. */
export interface FirebaseEmulatorPorts {
	host: Partial<Record<FirebaseEmulator, string>>;
	port: Partial<Record<FirebaseEmulator, number>>;
	hub: number;
	logging: number;
	ui?: number;
	firestoreWebsocket?: number;
	eventarc?: number;
	tasks?: number;
	dataconnectPostgres?: number;
}

/**
 * Where the suite listens when `firebase.json` names no host: loopback, or
 * every interface for `firebase({ reachable: true })`.
 */
export function suiteListenHost(reachable: boolean): string {
	return reachable ? "0.0.0.0" : "127.0.0.1";
}

/** How a client reaches the suite (see {@link emulatorPorts}). */
export interface EmulatorDialOptions {
	/** The listen host for an emulator `firebase.json` gives none. Default: `127.0.0.1` */
	listenHost?: string;
	/**
	 * Where a client dials an emulator listening on every interface: another
	 * machine's browser takes the URL host. Default: `127.0.0.1`
	 */
	wildcardHost?: string;
}

const WILDCARD_HOSTS = ["0.0.0.0", "::"];

/**
 * The address a client dials for a configured listen host. A wildcard becomes
 * `wildcardHost`, and `localhost` (which can resolve to `::1` alone)
 * `127.0.0.1`.
 */
function dialHost(host: unknown, wildcardHost = "127.0.0.1"): string {
	if (typeof host !== "string" || host === "" || host === "localhost") {
		return "127.0.0.1";
	}
	return WILDCARD_HOSTS.includes(host) ? wildcardHost : host;
}

/**
 * The host the integration's app declares: where the Emulator UI listens (the
 * hub with the UI off), so its URLs name an address it answers on. An app's
 * `host` takes loopback or a wildcard, so `localhost` and `::1` read as
 * `127.0.0.1`, and a LAN address leaves it undeclared.
 */
export function anchorListenHost(
	raw: Json,
	listenHost = "127.0.0.1",
): string | undefined {
	const block = emulatorsBlock(raw);
	const own = record(block[uiEnabled(raw) ? "ui" : "hub"]).host;
	const host = typeof own === "string" && own !== "" ? own : listenHost;
	if (WILDCARD_HOSTS.includes(host)) return host;
	return isLoopbackBind(host) ? "127.0.0.1" : undefined;
}

/** Every port of the selected emulators, moved by this checkout's offset. */
export function emulatorPorts(
	raw: Json,
	selected: readonly FirebaseEmulator[],
	offset: number,
	dial: EmulatorDialOptions = {},
): FirebaseEmulatorPorts {
	const block = emulatorsBlock(raw);
	const at = (key: string, fallback: number) =>
		basePort(block, key, fallback) + offset;
	const has = (name: FirebaseEmulator) => selected.includes(name);
	const firestore = record(block.firestore);
	const dataconnect = record(block.dataconnect);

	return {
		host: recordFromKeys(selected, (name) =>
			dialHost(record(block[name]).host ?? dial.listenHost, dial.wildcardHost),
		),
		port: recordFromKeys(selected, (name) =>
			at(name, FIREBASE_DEFAULT_PORTS[name]),
		),
		hub: at("hub", FIREBASE_DEFAULT_PORTS.hub),
		logging: at("logging", FIREBASE_DEFAULT_PORTS.logging),
		ui: uiEnabled(raw) ? at("ui", FIREBASE_DEFAULT_PORTS.ui) : undefined,
		firestoreWebsocket: has("firestore")
			? (ownPort(firestore.websocketPort) ??
					FIREBASE_DEFAULT_PORTS.firestoreWebsocket) + offset
			: undefined,
		eventarc: has("functions")
			? at("eventarc", FIREBASE_DEFAULT_PORTS.eventarc)
			: undefined,
		tasks: has("functions")
			? at("tasks", FIREBASE_DEFAULT_PORTS.tasks)
			: undefined,
		dataconnectPostgres: has("dataconnect")
			? (ownPort(dataconnect.postgresPort) ??
					FIREBASE_DEFAULT_PORTS.dataconnectPostgres) + offset
			: undefined,
	};
}

/**
 * Contiguous emulator ports packed directly after `anchor` (`anchor + 1`,
 * `anchor + 2`, …) in the exact order {@link suitePorts} declares `extraPorts`,
 * for `portMode: "slab"`. `nextPort` is the slot immediately following the
 * suite ports (used for `inspectFunctions` when enabled).
 */
export function emulatorPortsInSlab(
	raw: Json,
	selected: readonly FirebaseEmulator[],
	anchor: number,
	dial: EmulatorDialOptions = {},
): { ports: FirebaseEmulatorPorts; nextPort: number } {
	const block = emulatorsBlock(raw);
	const has = (name: FirebaseEmulator) => selected.includes(name);
	const hasUi = uiEnabled(raw);
	let next = anchor + 1;
	const take = () => next++;

	const port = recordFromKeys(selected, () => take());
	const hub = hasUi ? take() : anchor;
	const logging = take();
	const ui = hasUi ? anchor : undefined;
	const firestoreWebsocket = has("firestore") ? take() : undefined;
	const eventarc = has("functions") ? take() : undefined;
	const tasks = has("functions") ? take() : undefined;
	const dataconnectPostgres = has("dataconnect") ? take() : undefined;

	return {
		ports: {
			host: recordFromKeys(selected, (name) =>
				dialHost(
					record(block[name]).host ?? dial.listenHost,
					dial.wildcardHost,
				),
			),
			port,
			hub,
			logging,
			ui,
			firestoreWebsocket,
			eventarc,
			tasks,
			dataconnectPostgres,
		},
		nextPort: next,
	};
}

/**
 * Every port the suite listens on except `anchor`, the app's own: what the
 * app declares as `extraPorts`, so the allocator claims and probes them.
 */
export function suitePorts(
	ports: FirebaseEmulatorPorts,
	anchor: number,
): number[] {
	return [
		...Object.values(ports.port),
		ports.hub,
		ports.logging,
		ports.ui,
		ports.firestoreWebsocket,
		ports.eventarc,
		ports.tasks,
		ports.dataconnectPostgres,
	].filter((port): port is number => port !== undefined && port !== anchor);
}

/**
 * The inspector port firebase-tools' `--inspect-functions` falls back to.
 * Every checkout moves it with its block, so two never share it.
 */
export const FUNCTIONS_INSPECTOR_BASE_PORT = 9229;

/**
 * The base port of `firebase({ inspectFunctions })`: `true` is
 * {@link FUNCTIONS_INSPECTOR_BASE_PORT}, a number is its own base. Moved by
 * the checkout's offset like every other port of the suite.
 */
export function inspectorBasePort(
	option: boolean | number | undefined,
): number | undefined {
	if (option === undefined || option === false) return undefined;
	return option === true ? FUNCTIONS_INSPECTOR_BASE_PORT : option;
}

/**
 * Where the shared worker's inspector listens: firebase-tools passes
 * `--inspect=<host>:<port>` with the Functions emulator's host, a wildcard
 * made connectable (`connectableHostname`: `0.0.0.0` → `127.0.0.1`,
 * `::` → `::1`). buncargo writes `127.0.0.1` when the config sets none.
 */
export function inspectorAddress(raw: Json, port: number): string {
	const host = record(emulatorsBlock(raw).functions).host;
	const listen = typeof host === "string" && host !== "" ? host : "127.0.0.1";
	const connectable =
		listen === "0.0.0.0"
			? "127.0.0.1"
			: listen === "::" || listen === "[::]"
				? "[::1]"
				: urlHost(listen);
	return `${connectable}:${port}`;
}

/** `host` as a URL's host: an IPv6 address in brackets. */
export function urlHost(host: string): string {
	return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/**
 * How many Node.js codebases `functions` lists. firebase-tools refuses one
 * inspector port for more than one ("Cannot debug on a single port with
 * multiple codebases").
 */
export function nodeCodebaseCount(raw: Json): number {
	return functionsCodebases(raw).filter((codebase) => {
		const runtime = codebase.runtime;
		return typeof runtime !== "string" || runtime.startsWith("node");
	}).length;
}

/**
 * Collapse multi-target `storage` arrays (`[{ target, rules }, …]`) to a single
 * `{ rules }` object for `demo-*` projects: `.firebaserc` has no target
 * mappings for a demo project id, so `firebase emulators:start --project demo-*`
 * fails on named storage targets. Prefers the `"default"` target, else the
 * first entry with `rules`.
 */
function normalizeDemoStorage(storage: unknown, projectId: string): unknown {
	if (!projectId.startsWith("demo-") || !Array.isArray(storage)) {
		return storage;
	}

	const withRules = storage.filter(
		(entry): entry is Json & { rules: string } =>
			isRecord(entry) && typeof entry.rules === "string" && entry.rules !== "",
	);
	const chosen =
		withRules.find((entry) => entry.target === "default") ?? withRules[0];
	return chosen ? { rules: chosen.rules } : storage;
}

/**
 * Symlink placed inside the external Firebase wrapper directory beside
 * `firebase.buncargo.json`, pointing at the directory that holds the repo's
 * `firebase.json`.
 *
 * `firebase-tools` resolves `firebase.json` paths with
 * `path.normalize(path.join(projectDir, pathName))` and rejects anything that
 * traverses outside `projectDir` (`..`). Rewriting relative paths under this
 * child symlink keeps them strictly inside `projectDir` while leaving zero
 * files in the target checkout.
 */
export const EXTERNAL_FIREBASE_PROJECT_LINK = "project";

/**
 * Top-level `firebase.json` sections whose relative path fields must be
 * prefixed with {@link EXTERNAL_FIREBASE_PROJECT_LINK} when the generated
 * config is written outside the checkout (external config mode).
 */
const FIREBASE_RELATIVE_PATH_FIELDS: Readonly<
	Record<string, readonly string[]>
> = {
	firestore: ["rules", "indexes"],
	functions: ["source"],
	storage: ["rules"],
	database: ["rules"],
	hosting: ["public"],
	dataconnect: ["source"],
	apphosting: ["rootDir"],
};

/**
 * Prefix one relative `firebase.json` path with `linkName` so it stays
 * relative inside the external wrapper directory (`"."` -> `"project"`,
 * `"./apps/functions"` -> `"project/apps/functions"`).
 */
export function prefixExternalFirebasePath(
	value: string,
	linkName: string = EXTERNAL_FIREBASE_PROJECT_LINK,
): string {
	const trimmed = value.trim();
	if (trimmed === "" || isAbsolute(trimmed)) return value;
	const normalized = posix.normalize(trimmed.replaceAll("\\", "/"));
	if (normalized === "..") return value;
	if (normalized.startsWith("../")) return value;
	return normalized === "." ? linkName : posix.join(linkName, normalized);
}

function rewriteRelativePathField(value: unknown, linkName: string): unknown {
	if (typeof value !== "string") return value;
	return prefixExternalFirebasePath(value, linkName);
}

function rewriteSectionPaths(
	section: string,
	entry: unknown,
	fields: readonly string[],
	linkName: string,
): unknown {
	if (Array.isArray(entry)) {
		return entry.map((item) =>
			rewriteSectionPaths(section, item, fields, linkName),
		);
	}
	if (!isRecord(entry)) return entry;

	let changed = false;
	const next: Json = { ...entry };
	for (const field of fields) {
		if (!(field in next)) {
			// `firebase-tools` defaults `functions.source` to `"functions"` relative
			// to `projectDir`; make it explicit under the project symlink so it does
			// not look inside the external wrapper dir.
			if (section === "functions" && field === "source") {
				next[field] = posix.join(linkName, "functions");
				changed = true;
			}
			continue;
		}
		const rewritten = rewriteRelativePathField(next[field], linkName);
		if (rewritten !== next[field]) {
			next[field] = rewritten;
			changed = true;
		}
	}
	return changed ? next : entry;
}

/**
 * Rewrite relative file/directory paths in a `firebase.json` object to go
 * through `linkName` (default `"project"`), keeping every path relative inside
 * `projectDir` for `firebase-tools`' `Config.path()` check.
 */
export function rewriteFirebaseConfigPaths(
	raw: Json,
	linkName: string = EXTERNAL_FIREBASE_PROJECT_LINK,
): Json {
	let changed = false;
	const next: Json = { ...raw };
	for (const [section, fields] of Object.entries(
		FIREBASE_RELATIVE_PATH_FIELDS,
	)) {
		if (!(section in next)) continue;
		const updated = rewriteSectionPaths(
			section,
			next[section],
			fields,
			linkName,
		);
		if (updated !== next[section]) {
			next[section] = updated;
			changed = true;
		}
	}
	return changed ? next : raw;
}

/**
 * `firebase.json` with this checkout's ports.
 *
 * Every port is written out, because the CLI picks a free one for an unset
 * hub, UI, logging or Eventarc port, and nothing could then tell the apps
 * where it went. Listen hosts `firebase.json` leaves out default to
 * `listenHost` (see {@link suiteListenHost}).
 *
 * When `options.projectLink` is given (external configs where
 * `firebase.buncargo.json` is written outside the checkout), relative paths
 * (`firestore.rules`, `firestore.indexes`, `functions.source`, `storage.rules`,
 * etc.) are rewritten beneath that child symlink so `firebase-tools`'
 * `Config.path()` stays inside `projectDir` without writing any file in the
 * target checkout.
 */
export function generatedFirebaseConfig(
	raw: Json,
	selected: readonly FirebaseEmulator[],
	ports: FirebaseEmulatorPorts,
	projectId: string,
	listenHost = "127.0.0.1",
	options?: { projectLink?: string },
): Json {
	const block = emulatorsBlock(raw);
	const emulators: Json = { ...block };
	const listen = (key: string, port: number | undefined, extra: Json = {}) => {
		if (port === undefined) return;
		const own = record(block[key]);
		emulators[key] = { ...own, host: own.host ?? listenHost, port, ...extra };
	};

	for (const name of selected) listen(name, ports.port[name]);
	listen("hub", ports.hub);
	listen("logging", ports.logging);
	listen("ui", ports.ui);
	listen("eventarc", ports.eventarc);
	listen("tasks", ports.tasks);

	if (ports.firestoreWebsocket !== undefined) {
		listen("firestore", ports.port.firestore, {
			websocketPort: ports.firestoreWebsocket,
		});
	}
	if (ports.dataconnectPostgres !== undefined) {
		listen("dataconnect", ports.port.dataconnect, {
			postgresPort: ports.dataconnectPostgres,
		});
	}

	const generated: Json = {
		...raw,
		...(raw.storage !== undefined
			? { storage: normalizeDemoStorage(raw.storage, projectId) }
			: {}),
		emulators,
	};

	return options?.projectLink
		? rewriteFirebaseConfigPaths(generated, options.projectLink)
		: generated;
}

/**
 * What a process needs to reach the emulators: the variables
 * `firebase emulators:exec` sets (the Admin SDK and Google Cloud clients read
 * them), and `FIREBASE_FUNCTIONS_EMULATOR_HOST` and `FIREBASE_PROJECT_ID` for
 * the web SDK's `connect*Emulator` calls, which read nothing themselves.
 */
export function emulatorEnv(
	selected: readonly FirebaseEmulator[],
	ports: FirebaseEmulatorPorts,
	projectId: string,
): Record<string, string> {
	const address = (name: FirebaseEmulator) =>
		`${ports.host[name]}:${ports.port[name]}`;
	const has = (name: FirebaseEmulator) => selected.includes(name);

	return {
		FIREBASE_PROJECT_ID: projectId,
		GCLOUD_PROJECT: projectId,
		GOOGLE_CLOUD_PROJECT: projectId,
		FIREBASE_EMULATOR_HUB: `127.0.0.1:${ports.hub}`,
		...(has("firestore")
			? {
					FIRESTORE_EMULATOR_HOST: address("firestore"),
					FIREBASE_FIRESTORE_EMULATOR_ADDRESS: address("firestore"),
				}
			: {}),
		...(has("auth") ? { FIREBASE_AUTH_EMULATOR_HOST: address("auth") } : {}),
		...(has("database")
			? { FIREBASE_DATABASE_EMULATOR_HOST: address("database") }
			: {}),
		...(has("storage")
			? {
					FIREBASE_STORAGE_EMULATOR_HOST: address("storage"),
					STORAGE_EMULATOR_HOST: `http://${address("storage")}`,
				}
			: {}),
		...(has("pubsub") ? { PUBSUB_EMULATOR_HOST: address("pubsub") } : {}),
		...(has("functions")
			? {
					FIREBASE_FUNCTIONS_EMULATOR_HOST: address("functions"),
					CLOUD_EVENTARC_EMULATOR_HOST: `http://127.0.0.1:${ports.eventarc}`,
					CLOUD_TASKS_EMULATOR_HOST: `127.0.0.1:${ports.tasks}`,
				}
			: {}),
		...(has("dataconnect")
			? {
					FIREBASE_DATA_CONNECT_EMULATOR_HOST: `http://${address("dataconnect")}`,
					DATA_CONNECT_EMULATOR_HOST: address("dataconnect"),
					FIREBASE_DATACONNECT_EMULATOR_HOST: address("dataconnect"),
				}
			: {}),
	};
}

/** The variables browser code needs, for `publicEnvPrefix` copies. */
export const FIREBASE_PUBLIC_ENV = [
	"FIREBASE_PROJECT_ID",
	"FIRESTORE_EMULATOR_HOST",
	"FIREBASE_AUTH_EMULATOR_HOST",
	"FIREBASE_DATABASE_EMULATOR_HOST",
	"FIREBASE_STORAGE_EMULATOR_HOST",
	"FIREBASE_FUNCTIONS_EMULATOR_HOST",
] as const;

/**
 * An address nothing answers on (the discard port): where a client is sent
 * for an emulator this run does not start, so it fails at once instead of
 * reaching another checkout's emulator on the SDK's default port.
 */
export const UNREACHABLE_EMULATOR_HOST = "127.0.0.1:9";

/** The emulators the web SDK's `connect*Emulator` calls dial, by the variable naming each. */
const WEB_SDK_EMULATOR_ENV: Partial<Record<FirebaseEmulator, string>> = {
	auth: "FIREBASE_AUTH_EMULATOR_HOST",
	firestore: "FIRESTORE_EMULATOR_HOST",
	database: "FIREBASE_DATABASE_EMULATOR_HOST",
	storage: "FIREBASE_STORAGE_EMULATOR_HOST",
	functions: "FIREBASE_FUNCTIONS_EMULATOR_HOST",
};

/**
 * {@link UNREACHABLE_EMULATOR_HOST} for each emulator the web SDK dials that
 * `selected` leaves out, under the name {@link emulatorEnv} would give it.
 */
export function unselectedEmulatorEnv(
	selected: readonly FirebaseEmulator[],
): Record<string, string> {
	return Object.fromEntries(
		Object.entries(WEB_SDK_EMULATOR_ENV)
			.filter(([name]) => !selected.includes(name as FirebaseEmulator))
			.map(([, variable]) => [variable, UNREACHABLE_EMULATOR_HOST]),
	);
}

/**
 * The browser SDK's `initializeApp` config for an emulated project. The
 * emulators never check the API key, and the client uploads nothing without
 * a default bucket, even to the Storage emulator. `authDomain` is the host
 * people open the app at: `localhost`, or the URL host for a reachable suite.
 */
export function firebaseWebConfig(
	projectId: string,
	authDomain = "localhost",
): string {
	return JSON.stringify({
		projectId,
		apiKey: "fake-api-key",
		authDomain,
		storageBucket: `${projectId}.appspot.com`,
	});
}

/** A jar or zip `firebase-tools` downloads on an emulator's first start. */
export interface EmulatorDownload {
	/** What `firebase setup:emulators:<name>` takes. */
	readonly name:
		"firestore" | "database" | "pubsub" | "storage" | "ui" | "dataconnect";
	/** The cache entry's name up to its version (`cloud-firestore-emulator-v1.19.7.jar`). */
	readonly prefix: string;
}

/** The emulators with a download of their own; the rest run on the CLI's Node. */
const EMULATOR_DOWNLOADS: Partial<Record<FirebaseEmulator, EmulatorDownload>> =
	{
		firestore: { name: "firestore", prefix: "cloud-firestore-emulator-" },
		database: { name: "database", prefix: "firebase-database-emulator-" },
		pubsub: { name: "pubsub", prefix: "pubsub-emulator-" },
		storage: { name: "storage", prefix: "cloud-storage-rules-runtime-" },
		dataconnect: { name: "dataconnect", prefix: "dataconnect-emulator-" },
	};

const UI_DOWNLOAD: EmulatorDownload = { name: "ui", prefix: "ui-v" };

/**
 * The downloads `selected` (and the Emulator UI, when `ui`) need that the
 * CLI's cache (`cached`, the names in `~/.cache/firebase/emulators`) lacks.
 */
export function missingEmulatorDownloads(
	selected: readonly FirebaseEmulator[],
	ui: boolean,
	cached: readonly string[],
): EmulatorDownload[] {
	const needed = [
		...selected.flatMap((name) => EMULATOR_DOWNLOADS[name] ?? []),
		...(ui ? [UI_DOWNLOAD] : []),
	];
	return needed.filter(
		(download) => !cached.some((entry) => entry.startsWith(download.prefix)),
	);
}
