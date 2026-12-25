/**
 * The emulator suite as `firebase-tools` lays it out: which emulators a
 * `firebase.json` starts, their base ports, and the env the CLI hands
 * processes it runs itself (`emulators:exec`). Pure, so the integration's
 * decisions are tested without the CLI.
 */

import { isAbsolute, posix } from "node:path";
import { isRecord, recordFromKeys } from "hanzio";
import { recordOrEmpty } from "../core/json-shape";
import { isLoopbackBind } from "../core/ports";
import { functionsCodebases } from "./project";

/** In the order `firebase-tools` lists them. */
export const FIREBASE_EMULATORS = [
	"apphosting",
	"auth",
	"functions",
	"firestore",
	"database",
	"hosting",
	"pubsub",
	"storage",
	"dataconnect",
] as const;

/** Emulators `emulators:start --only` can name. */
export type FirebaseEmulator = (typeof FIREBASE_EMULATORS)[number];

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
	return recordOrEmpty(raw.emulators);
}

function ownPort(value: unknown): number | undefined {
	const port = Number(value);
	return Number.isInteger(port) && port > 0 ? port : undefined;
}

type PortName = keyof typeof FIREBASE_DEFAULT_PORTS;

function basePort(block: Json, name: PortName): number {
	return (
		ownPort(recordOrEmpty(block[name]).port) ?? FIREBASE_DEFAULT_PORTS[name]
	);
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
	return recordOrEmpty(emulatorsBlock(raw).ui).enabled !== false;
}

/**
 * What the integration's app stands for: the Emulator UI, the one a person
 * opens, or the hub when the UI is off.
 */
function anchorName(raw: Json): "ui" | "hub" {
	return uiEnabled(raw) ? "ui" : "hub";
}

/** The port the integration's app is given; every other moves by the same offset. */
export function anchorPort(raw: Json): number {
	return basePort(emulatorsBlock(raw), anchorName(raw));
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
	/** The shared Functions worker's inspector (`inspectFunctions`). */
	inspector?: number;
}

/** What {@link emulatorPorts} needs besides the config. */
export interface SuitePortOptions {
	/** The base port of the Functions inspector, when the run starts it. */
	inspectorBase?: number;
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
	listenHost: string,
): string | undefined {
	const own = recordOrEmpty(emulatorsBlock(raw)[anchorName(raw)]).host;
	const host = typeof own === "string" && own !== "" ? own : listenHost;
	if (WILDCARD_HOSTS.includes(host)) return host;
	return isLoopbackBind(host) ? "127.0.0.1" : undefined;
}

/**
 * Every port the suite listens on, where `place` puts it. It is asked in the
 * order {@link suitePorts} declares them, which is what makes a slab's
 * consecutive ports the ones the allocator claimed.
 */
function placeSuite(
	raw: Json,
	selected: readonly FirebaseEmulator[],
	options: SuitePortOptions,
	place: (name: string, base: number) => number,
): FirebaseEmulatorPorts {
	const block = emulatorsBlock(raw);
	const at = (name: PortName) => place(name, basePort(block, name));
	/** A second socket of an emulator's, under a field of its block. */
	const beside = (emulator: FirebaseEmulator, field: string, name: PortName) =>
		place(
			name,
			ownPort(recordOrEmpty(block[emulator])[field]) ??
				FIREBASE_DEFAULT_PORTS[name],
		);
	const has = (name: FirebaseEmulator) => selected.includes(name);

	return {
		host: recordFromKeys(selected, (name) =>
			dialHost(
				recordOrEmpty(block[name]).host ?? options.listenHost,
				options.wildcardHost,
			),
		),
		port: recordFromKeys(selected, at),
		hub: at("hub"),
		logging: at("logging"),
		ui: uiEnabled(raw) ? at("ui") : undefined,
		firestoreWebsocket: has("firestore")
			? beside("firestore", "websocketPort", "firestoreWebsocket")
			: undefined,
		eventarc: has("functions") ? at("eventarc") : undefined,
		tasks: has("functions") ? at("tasks") : undefined,
		dataconnectPostgres: has("dataconnect")
			? beside("dataconnect", "postgresPort", "dataconnectPostgres")
			: undefined,
		inspector:
			options.inspectorBase === undefined
				? undefined
				: place("inspector", options.inspectorBase),
	};
}

/** Every port of the selected emulators, moved by this checkout's offset. */
export function emulatorPorts(
	raw: Json,
	selected: readonly FirebaseEmulator[],
	offset: number,
	options: SuitePortOptions = {},
): FirebaseEmulatorPorts {
	return placeSuite(raw, selected, options, (_name, base) => base + offset);
}

/**
 * The suite's ports packed directly after `anchor`, the app's own (`anchor + 1`,
 * `anchor + 2`, …), for `portMode: "slab"`.
 */
export function emulatorPortsInSlab(
	raw: Json,
	selected: readonly FirebaseEmulator[],
	anchor: number,
	options: SuitePortOptions,
): FirebaseEmulatorPorts {
	let next = anchor + 1;
	return placeSuite(raw, selected, options, (name) =>
		name === anchorName(raw) ? anchor : next++,
	);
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

/** The base port of `firebase({ inspectFunctions })`. */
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
	const host = recordOrEmpty(emulatorsBlock(raw).functions).host;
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
 * The symlink to `firebase.json`'s own directory, beside a generated config
 * written outside the checkout. `firebase-tools` refuses any path that leaves
 * the config's directory (`..`), so the checkout's files are named through it.
 */
export const EXTERNAL_FIREBASE_PROJECT_LINK = "project";

/** The `firebase.json` fields holding a path, by section. */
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

/** `"./apps/functions"` -> `"project/apps/functions"`, `"."` -> `"project"`. */
export function prefixExternalFirebasePath(value: string): string {
	const trimmed = value.trim();
	if (trimmed === "" || isAbsolute(trimmed)) return value;
	const normalized = posix.normalize(trimmed.replaceAll("\\", "/"));
	if (normalized === ".." || normalized.startsWith("../")) return value;
	return posix.join(EXTERNAL_FIREBASE_PROJECT_LINK, normalized);
}

function rewriteSectionPaths(section: string, entry: unknown): unknown {
	if (Array.isArray(entry)) {
		return entry.map((item) => rewriteSectionPaths(section, item));
	}
	if (!isRecord(entry)) return entry;

	const next: Json = { ...entry };
	// firebase-tools' default, which would name a folder beside the link.
	if (section === "functions" && !("source" in next)) next.source = "functions";
	for (const field of FIREBASE_RELATIVE_PATH_FIELDS[section]) {
		const path = next[field];
		if (typeof path === "string") {
			next[field] = prefixExternalFirebasePath(path);
		}
	}
	return next;
}

/** `raw` with its relative paths going through {@link EXTERNAL_FIREBASE_PROJECT_LINK}. */
export function rewriteFirebaseConfigPaths(raw: Json): Json {
	const next: Json = { ...raw };
	for (const section of Object.keys(FIREBASE_RELATIVE_PATH_FIELDS)) {
		if (section in next) {
			next[section] = rewriteSectionPaths(section, next[section]);
		}
	}
	return next;
}

/**
 * `firebase.json` with this checkout's ports.
 *
 * Every port is written out, because the CLI picks a free one for an unset
 * hub, UI, logging or Eventarc port, and nothing could then tell the apps
 * where it went. Listen hosts `firebase.json` leaves out are `listenHost`.
 */
export function generatedFirebaseConfig(
	raw: Json,
	selected: readonly FirebaseEmulator[],
	ports: FirebaseEmulatorPorts,
	projectId: string,
	listenHost: string,
): Json {
	const block = emulatorsBlock(raw);
	const emulators: Json = { ...block };
	const listen = (key: string, port: number | undefined, extra?: Json) => {
		if (port === undefined) return;
		const own = recordOrEmpty(block[key]);
		emulators[key] = { ...own, host: own.host ?? listenHost, port, ...extra };
	};

	const besides: Partial<Record<FirebaseEmulator, Json>> = {
		firestore: { websocketPort: ports.firestoreWebsocket },
		dataconnect: { postgresPort: ports.dataconnectPostgres },
	};
	for (const name of selected) listen(name, ports.port[name], besides[name]);
	listen("hub", ports.hub);
	listen("logging", ports.logging);
	listen("ui", ports.ui);
	listen("eventarc", ports.eventarc);
	listen("tasks", ports.tasks);

	return {
		...raw,
		...(raw.storage !== undefined
			? { storage: normalizeDemoStorage(raw.storage, projectId) }
			: {}),
		emulators,
	};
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

/**
 * An address nothing answers on (the discard port): where a client is sent
 * for an emulator this run does not start, so it fails at once instead of
 * reaching another checkout's emulator on the SDK's default port.
 */
export const UNREACHABLE_EMULATOR_HOST = "127.0.0.1:9";

/** The emulators the web SDK's `connect*Emulator` calls dial, by the variable naming each. */
const WEB_SDK_EMULATOR_ENV: Partial<Record<FirebaseEmulator, string>> = {
	firestore: "FIRESTORE_EMULATOR_HOST",
	auth: "FIREBASE_AUTH_EMULATOR_HOST",
	database: "FIREBASE_DATABASE_EMULATOR_HOST",
	storage: "FIREBASE_STORAGE_EMULATOR_HOST",
	functions: "FIREBASE_FUNCTIONS_EMULATOR_HOST",
};

/** The variables browser code needs, for `publicEnvPrefix` copies. */
export const FIREBASE_PUBLIC_ENV = [
	"FIREBASE_PROJECT_ID",
	...Object.values(WEB_SDK_EMULATOR_ENV),
];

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

/**
 * What `firebase-tools` downloads on an emulator's first start: the cache
 * entry's name up to its version (`cloud-firestore-emulator-v1.19.7.jar`), by
 * what `firebase setup:emulators:<name>` takes. The other emulators run on
 * the CLI's Node.
 */
const DOWNLOAD_PREFIXES: Partial<Record<FirebaseEmulator | "ui", string>> = {
	firestore: "cloud-firestore-emulator-",
	database: "firebase-database-emulator-",
	pubsub: "pubsub-emulator-",
	storage: "cloud-storage-rules-runtime-",
	dataconnect: "dataconnect-emulator-",
	ui: "ui-v",
};

/**
 * The downloads `selected` (and the Emulator UI, when `ui`) need that the
 * CLI's cache (`cached`, the names in `~/.cache/firebase/emulators`) lacks.
 */
export function missingEmulatorDownloads(
	selected: readonly FirebaseEmulator[],
	ui: boolean,
	cached: readonly string[],
): string[] {
	const needed = [...selected, ...(ui ? ["ui" as const] : [])];
	return needed.filter((name) => {
		const prefix = DOWNLOAD_PREFIXES[name];
		return (
			prefix !== undefined && !cached.some((entry) => entry.startsWith(prefix))
		);
	});
}
