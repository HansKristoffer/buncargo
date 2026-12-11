import { afterEach, describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { FIREBASE_CONFIG_PATH_ENV } from "../core/runtime-flags";
import { getExternalProjectStateDir } from "../core/state-paths";
import { useTempDirs, useTempHome } from "../core/test-env.testing";
import { internalsOf } from "../environment";
import { clearDevEnvCache, loadDevEnv } from "../loader";
import {
	EXTERNAL_FIREBASE_PROJECT_LINK,
	emulatorPorts,
	generatedFirebaseConfig,
	rewriteFirebaseConfigPaths,
} from "./emulators";
import { FIREBASE_WATCH_IGNORE } from "./watch-path";

const tempDir = useTempDirs();
const home = useTempHome();
const BUNCARGO_SRC = join(import.meta.dir, "..", "index.ts");
const FIREBASE_SRC = join(import.meta.dir, "index.ts");

/** Exact `firebase-tools` `Config.path(pathName)` contract: `join(projectDir, pathName)` must stay inside `projectDir`. */
function firebaseToolsConfigPath(projectDir: string, pathName: string): string {
	const outPath = normalize(join(projectDir, pathName));
	if (relative(projectDir, outPath).includes("..")) {
		throw new Error(`${pathName} is outside of project directory`);
	}
	return outPath;
}

afterEach(() => {
	clearDevEnvCache();
});

describe("rewriteFirebaseConfigPaths", () => {
	it("rewrites relative paths in firestore, functions (object & array), storage (object & array), database, and hosting beneath the project symlink", () => {
		const rewritten = rewriteFirebaseConfigPaths({
			firestore: {
				rules: "firestore.rules",
				indexes: "./firestore.indexes.json",
			},
			functions: [
				{ codebase: "default", source: "apps/functions" },
				{ codebase: "implicit" },
				{ codebase: "other", source: "/already/absolute/fn" },
			],
			storage: [
				{ target: "default", rules: "storage.rules" },
				{ target: "uploads", rules: "rules/uploads.rules" },
			],
			database: { rules: "database.rules.json" },
			hosting: { public: "dist/public" },
			dataconnect: { source: "dataconnect" },
			apphosting: { rootDir: "." },
		});

		expect(rewritten).toEqual({
			firestore: {
				rules: "project/firestore.rules",
				indexes: "project/firestore.indexes.json",
			},
			functions: [
				{ codebase: "default", source: "project/apps/functions" },
				{ codebase: "implicit", source: "project/functions" },
				{ codebase: "other", source: "/already/absolute/fn" },
			],
			storage: [
				{ target: "default", rules: "project/storage.rules" },
				{ target: "uploads", rules: "project/rules/uploads.rules" },
			],
			database: { rules: "project/database.rules.json" },
			hosting: { public: "project/dist/public" },
			dataconnect: { source: "project/dataconnect" },
			apphosting: { rootDir: "project" },
		});
	});

	it("rewrites single-object functions and demo-collapsed storage in generatedFirebaseConfig", () => {
		const raw = {
			firestore: {
				rules: "firestore.rules",
				indexes: "firestore.indexes.json",
			},
			functions: { source: "functions" },
			storage: [
				{ target: "default", rules: "storage.rules" },
				{ target: "extra", rules: "extra.rules" },
			],
		};
		const selected = ["firestore", "functions", "storage"] as const;
		const ports = emulatorPorts(raw, selected, 0);
		const generated = generatedFirebaseConfig(
			raw,
			selected,
			ports,
			"demo-kanpla",
			"127.0.0.1",
			{ projectLink: EXTERNAL_FIREBASE_PROJECT_LINK },
		);

		expect(generated.firestore).toEqual({
			rules: "project/firestore.rules",
			indexes: "project/firestore.indexes.json",
		});
		expect(generated.functions).toEqual({
			source: "project/functions",
		});
		expect(generated.storage).toEqual({
			rules: "project/storage.rules",
		});
	});
});

describe("buncargo/firebase with external config", () => {
	it("writes firebase.buncargo.json under external state dir, satisfies firebase-tools Config.path() via symlink, keeps chokidar hot-reload, and writes zero files in checkout root", async () => {
		const base = tempDir("buncargo-fb-ext-");
		const checkout = join(base, "kanpla");
		mkdirSync(join(checkout, ".git"), { recursive: true });
		mkdirSync(join(checkout, "apps", "functions"), { recursive: true });
		mkdirSync(join(checkout, "apps", "worker-fn"), { recursive: true });
		writeFileSync(
			join(checkout, ".git", "config"),
			'[remote "origin"]\n\turl = git@github.com:Kanpla/kanpla.git\n',
		);
		writeFileSync(join(checkout, "firestore.rules"), "rules_version = '2';\n");
		writeFileSync(join(checkout, "firestore.indexes.json"), "{}\n");
		writeFileSync(join(checkout, "storage.rules"), "rules_version = '2';\n");
		writeFileSync(
			join(checkout, "firebase.json"),
			JSON.stringify({
				firestore: {
					rules: "firestore.rules",
					indexes: "firestore.indexes.json",
				},
				functions: [
					{ codebase: "main", source: "apps/functions" },
					{ codebase: "worker", source: "apps/worker-fn" },
				],
				storage: { rules: "storage.rules" },
			}),
		);
		const canonicalCheckout = realpathSync(checkout);

		const externalConfigPath = join(base, "external", "dev.config.ts");
		mkdirSync(join(base, "external"), { recursive: true });
		writeFileSync(
			externalConfigPath,
			`import { defineDevConfig } from ${JSON.stringify(BUNCARGO_SRC)};
import { firebase } from ${JSON.stringify(FIREBASE_SRC)};
export default defineDevConfig({
	projectPrefix: "kanpla",
	services: {},
	integrations: [firebase({ persist: "./emu-data" })],
});
`,
		);

		const env = await loadDevEnv({
			cwd: canonicalCheckout,
			configPath: externalConfigPath,
			fresh: true,
		});
		const externalDir = getExternalProjectStateDir(canonicalCheckout, home());
		const expectedConfigPath = join(
			externalDir,
			"firebase",
			"firebase.buncargo.json",
		);
		const expectedPersistDir = join(externalDir, "emu-data");

		const fbApp = env.apps.firebase;
		if (!fbApp) throw new Error("expected firebase app");
		expect(fbApp.devCommand).toContain(`--import ${expectedPersistDir}`);
		expect(fbApp.devCommand).toContain(
			`--export-on-exit ${expectedPersistDir}`,
		);
		// With `functions` selected, `watchPlan` routes `--config` through a
		// dot-free symlink so chokidar does not ignore `.buncargo`.
		expect(fbApp.devCommand).toContain(
			`--config "$${FIREBASE_CONFIG_PATH_ENV}"`,
		);

		const generatedEntry = env.generatedFiles?.find(
			(file) => file.path === expectedConfigPath,
		);
		expect(generatedEntry).toBeDefined();
		expect(generatedEntry?.gitignore).toBe(false);

		const written = internalsOf(env).renderGeneratedFiles();
		expect(written).toEqual([expectedConfigPath]);
		expect(existsSync(expectedConfigPath)).toBe(true);

		// Run beforeApp hook to materialize the external project symlink and
		// the dot-free watch symlink.
		const integration = env.integrations?.find((i) => i.name === "firebase");
		await integration?.beforeApp?.("firebase", {
			root: canonicalCheckout,
			projectName: env.projectName,
			isCI: false,
			portOffset: env.portOffset,
			portMode: env.portMode,
			env: {},
			extraPorts: {},
			localIp: "127.0.0.1",
			captured: {},
			ports: env.ports,
			urls: env.urls,
			loopbackUrls: env.loopbackUrls,
			publicUrls: env.publicUrls,
			links: env.links,
			exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
		});

		const appEnv = integration?.appEnv?.({
			root: canonicalCheckout,
			name: "firebase",
			config: fbApp,
			port: env.ports.firebase,
			workspaceId: env.workspaceId,
		});
		const linkedConfig = appEnv?.[FIREBASE_CONFIG_PATH_ENV];
		if (!linkedConfig) throw new Error("expected linked firebase config path");
		expect(FIREBASE_WATCH_IGNORE.test(linkedConfig)).toBe(false);
		expect(existsSync(linkedConfig)).toBe(true);

		const projectDir = dirname(linkedConfig);
		const parsed = JSON.parse(readFileSync(linkedConfig, "utf8"));
		expect(parsed.firestore).toEqual({
			rules: "project/firestore.rules",
			indexes: "project/firestore.indexes.json",
		});
		expect(parsed.functions).toEqual([
			{ codebase: "main", source: "project/apps/functions" },
			{ codebase: "worker", source: "project/apps/worker-fn" },
		]);
		expect(parsed.storage).toEqual({
			rules: "project/storage.rules",
		});

		// Verify `firebase-tools`' exact `Config.path()` contract resolves every
		// entry to the real checkout files without escaping `projectDir`.
		expect(
			realpathSync(firebaseToolsConfigPath(projectDir, parsed.firestore.rules)),
		).toBe(join(canonicalCheckout, "firestore.rules"));
		expect(
			realpathSync(
				firebaseToolsConfigPath(projectDir, parsed.firestore.indexes),
			),
		).toBe(join(canonicalCheckout, "firestore.indexes.json"));
		expect(
			realpathSync(
				firebaseToolsConfigPath(projectDir, parsed.functions[0].source),
			),
		).toBe(join(canonicalCheckout, "apps", "functions"));
		expect(
			realpathSync(firebaseToolsConfigPath(projectDir, parsed.storage.rules)),
		).toBe(join(canonicalCheckout, "storage.rules"));

		// Zero new files created inside the target checkout.
		expect(readdirSync(canonicalCheckout).sort()).toEqual([
			".git",
			"apps",
			"firebase.json",
			"firestore.indexes.json",
			"firestore.rules",
			"storage.rules",
		]);
		expect(existsSync(join(canonicalCheckout, "firebase.buncargo.json"))).toBe(
			false,
		);
	});

	it("leaves an absolute persist path untouched and passes external config directly when functions are not selected", async () => {
		const base = tempDir("buncargo-fb-ext-abs-");
		const checkout = join(base, "kanpla");
		const absPersist = join(base, "shared-firebase-data");
		mkdirSync(join(checkout, ".git"), { recursive: true });
		writeFileSync(
			join(checkout, "firebase.json"),
			JSON.stringify({ firestore: { rules: "firestore.rules" } }),
		);

		const externalConfigPath = join(base, "external", "dev.config.ts");
		mkdirSync(join(base, "external"), { recursive: true });
		writeFileSync(
			externalConfigPath,
			`import { defineDevConfig } from ${JSON.stringify(BUNCARGO_SRC)};
import { firebase } from ${JSON.stringify(FIREBASE_SRC)};
export default defineDevConfig({
	projectPrefix: "kanpla",
	services: {},
	integrations: [firebase({ persist: ${JSON.stringify(absPersist)} })],
});
`,
		);

		const env = await loadDevEnv({
			cwd: checkout,
			configPath: externalConfigPath,
			fresh: true,
		});
		const externalDir = getExternalProjectStateDir(
			realpathSync(checkout),
			home(),
		);
		const fbApp = env.apps.firebase;
		expect(fbApp?.devCommand).toContain(
			`--config ${join(externalDir, "firebase", "firebase.buncargo.json")}`,
		);
		expect(fbApp?.devCommand).toContain(`--import ${absPersist}`);
		expect(fbApp?.devCommand).toContain(`--export-on-exit ${absPersist}`);
	});
});
