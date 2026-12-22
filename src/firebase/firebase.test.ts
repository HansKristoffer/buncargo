import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { defineDevConfig } from "../config/define-config";
import {
	fakeBinary,
	freePorts,
	removeTempDir,
	useEnv,
	useTempDirs,
	useTempHome,
	withEnv,
} from "../core/test-env.testing";
import { lookupOnPath } from "../core/tool-binary";
import { getEnvVar } from "../core/utils";
import { createDevEnvironment, internalsOf } from "../environment";
import type {
	AnyDevEnvironment,
	CheckContext,
	DevConfig,
	GeneratedFileContext,
} from "../types";
import {
	evaluateJavaVersion,
	firebaseChecks,
	functionsNodeFix,
	parseJavaMajorVersion,
	requestedFunctionsNode,
} from "./checks";
import {
	anchorListenHost,
	anchorPort,
	emulatorPorts,
	generatedFirebaseConfig,
	selectEmulators,
} from "./emulators";
import { DEFAULT_JVM_FLAGS, emulatorTmpDir, firebase } from "./index";
import {
	describeJavaHeap,
	emulatorCloudSdkDir,
	mergeJvmFlags,
	resolveJavaFlags,
	resolveJavaHeapPlan,
	setsJavaHeap,
} from "./jvm";
import { readFirebaseProject } from "./project";

useTempHome("all");
useEnv({ BUNCARGO_PORT_OFFSET: "100" }, "all");
const sharedDir = useTempDirs("all");
const tempDir = useTempDirs();
let root = "";

const FIREBASE_JSON = `{
	// The CLI allows comments.
	"firestore": { "rules": "firestore.rules" },
	"functions": [{ "source": "functions", "codebase": "default" }],
	"hosting": { "source": "apps/web" },
	"emulators": {
		"auth": { "port": 9099 },
		"firestore": { "port": 8080 },
		"storage": { "port": 9199 },
		"hosting": { "port": 5000 },
		"ui": { "enabled": true },
		"singleProjectMode": true
	}
}`;

beforeAll(() => {
	root = sharedDir("buncargo-firebase-");
	writeFileSync(join(root, "package.json"), "{}");
	writeFileSync(join(root, "firebase.json"), FIREBASE_JSON);
});
afterAll(() => removeTempDir(emulatorTmpDir(root)));

describe("selectEmulators", () => {
	const raw = () => readFirebaseProject(root).raw;

	it("starts what firebase.json configures, except what serves the app", () => {
		// Functions has no `emulators` entry; configuring the product is enough.
		expect(selectEmulators(raw())).toEqual([
			"auth",
			"functions",
			"firestore",
			"storage",
		]);
	});

	it("starts exactly the emulators asked for", () => {
		expect(selectEmulators(raw(), ["hosting", "firestore"])).toEqual([
			"firestore",
			"hosting",
		]);
	});
});

describe("generatedFirebaseConfig", () => {
	it("moves every port by the offset and keeps everything else", () => {
		const raw = readFirebaseProject(root).raw;
		const selected = selectEmulators(raw);
		const generated = generatedFirebaseConfig(
			raw,
			selected,
			emulatorPorts(raw, selected, 100),
			"demo-myapp",
			"127.0.0.1",
		) as { emulators: Record<string, Record<string, unknown>> } & Record<
			string,
			unknown
		>;

		expect(generated.functions).toEqual(raw.functions);
		expect(generated.emulators).toHaveProperty("singleProjectMode", true);
		expect(generated.emulators.firestore).toEqual({
			host: "127.0.0.1",
			port: 8180,
			websocketPort: 9250,
		});
		// The CLI would pick a free one for each of these, and nothing could
		// then tell the apps where it went.
		expect(generated.emulators.hub?.port).toBe(4500);
		expect(generated.emulators.ui).toEqual({
			enabled: true,
			host: "127.0.0.1",
			port: 4100,
		});
		expect(generated.emulators.eventarc?.port).toBe(9399);
		expect(generated.emulators.tasks?.port).toBe(9599);
		// Not started, so left as configured.
		expect(generated.emulators.hosting).toEqual({ port: 5000 });
	});

	it("keeps firebase.json's own listen hosts, and dials a wildcard at the host given", () => {
		const raw = {
			emulators: {
				auth: { port: 9099, host: "192.168.1.5" },
				firestore: { port: 8080, host: "::" },
				ui: { port: 4000, host: "localhost" },
			},
		};
		const selected = selectEmulators(raw);
		const browser = emulatorPorts(raw, selected, 0, {
			listenHost: "0.0.0.0",
			wildcardHost: "worker.ts.net",
		});
		const generated = generatedFirebaseConfig(
			raw,
			selected,
			browser,
			"demo-x",
			"0.0.0.0",
		) as { emulators: Record<string, { host?: string }> };

		expect(generated.emulators.auth?.host).toBe("192.168.1.5");
		expect(generated.emulators.firestore?.host).toBe("::");
		expect(generated.emulators.ui?.host).toBe("localhost");
		expect(generated.emulators.hub?.host).toBe("0.0.0.0");
		expect(browser.host).toEqual({
			auth: "192.168.1.5",
			firestore: "worker.ts.net",
		});
		expect(emulatorPorts(raw, selected, 0).host.firestore).toBe("127.0.0.1");
		expect(anchorListenHost(raw, "0.0.0.0")).toBe("127.0.0.1");
		expect(anchorListenHost({}, "0.0.0.0")).toBe("0.0.0.0");
		expect(anchorListenHost({}, "127.0.0.1")).toBe("127.0.0.1");
		expect(
			anchorListenHost(
				{ emulators: { ui: { host: "192.168.1.5" } } },
				"127.0.0.1",
			),
		).toBeUndefined();
	});

	it("anchors on the hub when the UI is off", () => {
		expect(anchorPort({ emulators: { ui: { enabled: false } } })).toBe(4400);
		expect(anchorPort({ emulators: { ui: { port: 4321 } } })).toBe(4321);
	});

	it("normalizes multi-target storage arrays to a single rules object for demo-* projects", () => {
		const rawWithTargets = {
			storage: [
				{ target: "allergen-uploads", rules: "allergen.storage.rules" },
				{ target: "default", rules: "storage.rules" },
			],
			emulators: { storage: { port: 9199 } },
		};
		const selected = selectEmulators(rawWithTargets);
		const ports = emulatorPorts(rawWithTargets, selected, 0);

		// Prefers the "default" target for demo-* projects.
		const demoDefault = generatedFirebaseConfig(
			rawWithTargets,
			selected,
			ports,
			"demo-kanpla",
			"127.0.0.1",
		);
		expect(demoDefault.storage).toEqual({ rules: "storage.rules" });

		// Falls back to the first entry with rules when no "default" target exists.
		const rawNoDefault = {
			storage: [
				{ target: "no-rules" },
				{ target: "uploads", rules: "uploads.storage.rules" },
				{ target: "assets", rules: "assets.storage.rules" },
			],
			emulators: { storage: { port: 9199 } },
		};
		const demoFallback = generatedFirebaseConfig(
			rawNoDefault,
			selected,
			ports,
			"demo-kanpla",
			"127.0.0.1",
		);
		expect(demoFallback.storage).toEqual({ rules: "uploads.storage.rules" });

		// Leaves multi-target arrays intact for real Firebase projects (.firebaserc targets apply).
		const realProject = generatedFirebaseConfig(
			rawWithTargets,
			selected,
			ports,
			"kanpla-dev",
			"127.0.0.1",
		);
		expect(realProject.storage).toEqual(rawWithTargets.storage);

		// Single-object storage stays untouched.
		const rawSingle = {
			storage: { rules: "storage.rules" },
			emulators: { storage: { port: 9199 } },
		};
		expect(
			generatedFirebaseConfig(
				rawSingle,
				selected,
				ports,
				"demo-kanpla",
				"127.0.0.1",
			).storage,
		).toEqual({ rules: "storage.rules" });
	});
});

describe("firebase()", () => {
	const config: DevConfig = {
		projectPrefix: "myapp",
		services: {},
		apps: { web: { port: 3000, devCommand: "next dev" } },
		integrations: [firebase({ publicEnvPrefix: "NEXT_PUBLIC_" })],
	};

	it("runs this checkout's emulators on its own ports, and gives every app their hosts", () => {
		const env = createDevEnvironment(config, { root });
		const vars = env.buildEnvVars() as Record<string, string>;
		const app = env.apps.firebase;

		expect(env.ports.firebase).toBe(4100);
		expect(app?.devCommand).toContain(
			"emulators:start --config firebase.buncargo.json --project demo-myapp --only auth,functions,firestore,storage",
		);
		expect(app?.devCommand).toContain(
			"--import .firebase-emulator-data --export-on-exit .firebase-emulator-data",
		);
		expect(app?.stopGraceMs).toBe(60_000);
		expect(vars).toMatchObject({
			FIREBASE_PROJECT_ID: "demo-myapp",
			GCLOUD_PROJECT: "demo-myapp",
			GOOGLE_CLOUD_PROJECT: "demo-myapp",
			FIRESTORE_EMULATOR_HOST: "127.0.0.1:8180",
			FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9199",
			FIREBASE_STORAGE_EMULATOR_HOST: "127.0.0.1:9299",
			STORAGE_EMULATOR_HOST: "http://127.0.0.1:9299",
			FIREBASE_FUNCTIONS_EMULATOR_HOST: "127.0.0.1:5101",
			FIREBASE_EMULATOR_HUB: "127.0.0.1:4500",
			NEXT_PUBLIC_FIRESTORE_EMULATOR_HOST: "127.0.0.1:8180",
			NEXT_PUBLIC_FIREBASE_PROJECT_ID: "demo-myapp",
		});
		// Not emulated: a demo project's clients are sent where nothing answers.
		expect(vars.FIREBASE_DATABASE_EMULATOR_HOST).toBe("127.0.0.1:9");
		expect(vars.NEXT_PUBLIC_GCLOUD_PROJECT).toBeUndefined();
	});

	it("sends clients of an emulator the run does not start where nothing answers", () => {
		const lite = (options: Parameters<typeof firebase>[0]) =>
			createDevEnvironment(
				{
					...config,
					integrations: [
						firebase({
							publicEnvPrefix: "NEXT_PUBLIC_",
							emulators: ["auth", "firestore"],
							...options,
						}),
					],
				},
				{ root },
			).buildEnvVars() as Record<string, string>;

		const demo = lite({});
		expect(demo).toMatchObject({
			FIRESTORE_EMULATOR_HOST: "127.0.0.1:8180",
			FIREBASE_FUNCTIONS_EMULATOR_HOST: "127.0.0.1:9",
			FIREBASE_STORAGE_EMULATOR_HOST: "127.0.0.1:9",
			FIREBASE_DATABASE_EMULATOR_HOST: "127.0.0.1:9",
			NEXT_PUBLIC_FIREBASE_FUNCTIONS_EMULATOR_HOST: "127.0.0.1:9",
			NEXT_PUBLIC_FIREBASE_STORAGE_EMULATOR_HOST: "127.0.0.1:9",
		});
		// Server-side clients that only an emulator run sets stay out.
		expect(demo.STORAGE_EMULATOR_HOST).toBeUndefined();
		expect(demo.PUBSUB_EMULATOR_HOST).toBeUndefined();

		for (const vars of [
			lite({ unselectedEmulators: "unset" }),
			lite({ projectId: "my-app-dev" }),
		]) {
			expect(vars.FIRESTORE_EMULATOR_HOST).toBe("127.0.0.1:8180");
			expect(vars.FIREBASE_FUNCTIONS_EMULATOR_HOST).toBeUndefined();
			expect(vars.NEXT_PUBLIC_FIREBASE_FUNCTIONS_EMULATOR_HOST).toBeUndefined();
		}
		expect(
			lite({ projectId: "my-app-dev", unselectedEmulators: "unreachable" })
				.FIREBASE_FUNCTIONS_EMULATOR_HOST,
		).toBe("127.0.0.1:9");
	});

	describe("the functions discovery timeout", () => {
		const varsOf = (
			options: Parameters<typeof firebase>[0],
			env?: DevConfig["env"],
		) =>
			createDevEnvironment(
				{
					...config,
					...(env ? { env } : {}),
					integrations: [firebase(options)],
				},
				{ root },
			).buildEnvVars() as Record<string, string>;

		it("gives firebase-tools 60 s to list the functions when they are emulated", () => {
			expect(varsOf({}).FUNCTIONS_DISCOVERY_TIMEOUT).toBe("60");
			expect(
				varsOf({ emulators: ["auth", "firestore"] })
					.FUNCTIONS_DISCOVERY_TIMEOUT,
			).toBeUndefined();
		});

		it("leaves the config's own value and the shell's in place", () => {
			expect(
				varsOf({}, () => ({ FUNCTIONS_DISCOVERY_TIMEOUT: "120" }))
					.FUNCTIONS_DISCOVERY_TIMEOUT,
			).toBe("120");

			withEnv({ FUNCTIONS_DISCOVERY_TIMEOUT: "90" }, () => {
				expect(varsOf({}).FUNCTIONS_DISCOVERY_TIMEOUT).toBeUndefined();
			});
		});

		it("names the timeout when firebase-tools could not list the functions", () => {
			const app = createDevEnvironment(config, { root }).apps.firebase;
			const capture = app?.captures?.firebaseDiscoveryTimeout;
			expect(
				capture?.pattern.exec(
					"⬢  functions: Failed to load function definition from source: FirebaseError: User code failed to load. Cannot determine backend specification",
				)?.[0],
			).toBe("Cannot determine backend specification");

			const warnings: string[] = [];
			const warn = console.warn;
			console.warn = (message: string) => warnings.push(message);
			try {
				firebase().hooks?.onCapture?.(
					{ app: "firebase", name: "firebaseDiscoveryTimeout", value: "" },
					{ root } as never,
				);
			} finally {
				console.warn = warn;
			}
			expect(warnings.join("\n")).toContain("FUNCTIONS_DISCOVERY_TIMEOUT");
		});
	});

	it("writes the browser SDK's config for the emulated project into webConfigEnv", () => {
		const env = createDevEnvironment(
			{
				...config,
				integrations: [
					firebase({
						projectId: "demo-kanpla",
						webConfigEnv: "NEXT_PUBLIC_FIREBASE_CONFIG",
					}),
				],
			},
			{ root },
		);
		const vars = env.buildEnvVars() as Record<string, string>;
		expect(JSON.parse(vars.NEXT_PUBLIC_FIREBASE_CONFIG)).toEqual({
			projectId: "demo-kanpla",
			apiKey: "fake-api-key",
			authDomain: "localhost",
			storageBucket: "demo-kanpla.appspot.com",
		});
		const without = createDevEnvironment(config, { root }).buildEnvVars();
		expect(
			(without as Record<string, string>).NEXT_PUBLIC_FIREBASE_CONFIG,
		).toBeUndefined();
	});

	describe("hosts other machines reach", () => {
		useEnv({
			BUNCARGO_URL_HOST: "worker.ts.net",
			BUNCARGO_LOCAL_IP: "100.89.253.6",
		});

		const withOptions = (options: Parameters<typeof firebase>[0]) =>
			createDevEnvironment(
				{
					...config,
					integrations: [
						firebase({
							publicEnvPrefix: "NEXT_PUBLIC_",
							webConfigEnv: "NEXT_PUBLIC_FIREBASE_CONFIG",
							...options,
						}),
					],
				},
				{ root },
			);
		const rendered = (env: AnyDevEnvironment) =>
			JSON.parse(
				env.generatedFiles
					?.find((entry) => entry.path === "firebase.buncargo.json")
					?.render({
						ports: env.ports as Record<string, number>,
					} as GeneratedFileContext) ?? "{}",
			) as { emulators: Record<string, { host?: string }> };

		it("names the Emulator UI on loopback, where it listens, whatever BUNCARGO_URL_HOST says", () => {
			const env = withOptions({});
			const urls = env.urls as Record<string, string>;
			const vars = env.buildEnvVars() as Record<string, string>;

			expect(env.apps.firebase?.host).toBe("127.0.0.1");
			expect(urls.firebase).toBe("http://127.0.0.1:4100");
			expect(urls.firebaseLocal).toBe("http://127.0.0.1:4100");
			expect(vars.FIREBASE_URL).toBe("http://127.0.0.1:4100");
			// An app on every interface keeps the URL host.
			expect(urls.web).toBe("http://worker.ts.net:3100");
			expect(rendered(env).emulators.ui?.host).toBe("127.0.0.1");
			expect(vars.NEXT_PUBLIC_FIRESTORE_EMULATOR_HOST).toBe("127.0.0.1:8180");
		});

		it("with reachable, listens on every interface and gives only the browser's variables the URL host", () => {
			const env = withOptions({ reachable: true });
			const urls = env.urls as Record<string, string>;
			const vars = env.buildEnvVars() as Record<string, string>;
			const hosts = Object.fromEntries(
				Object.entries(rendered(env).emulators)
					.filter(([, value]) => typeof value === "object" && value.host)
					.map(([name, value]) => [name, value.host]),
			);

			expect(hosts).toEqual({
				auth: "0.0.0.0",
				functions: "0.0.0.0",
				firestore: "0.0.0.0",
				storage: "0.0.0.0",
				hub: "0.0.0.0",
				logging: "0.0.0.0",
				ui: "0.0.0.0",
				eventarc: "0.0.0.0",
				tasks: "0.0.0.0",
			});
			expect(env.apps.firebase?.host).toBe("0.0.0.0");
			expect(urls.firebase).toBe("http://worker.ts.net:4100");
			expect(urls.firebaseLocal).toBe("http://100.89.253.6:4100");
			expect(vars).toMatchObject({
				FIRESTORE_EMULATOR_HOST: "127.0.0.1:8180",
				FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9199",
				FIREBASE_STORAGE_EMULATOR_HOST: "127.0.0.1:9299",
				FIREBASE_FUNCTIONS_EMULATOR_HOST: "127.0.0.1:5101",
				FIREBASE_EMULATOR_HUB: "127.0.0.1:4500",
				NEXT_PUBLIC_FIRESTORE_EMULATOR_HOST: "worker.ts.net:8180",
				NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_HOST: "worker.ts.net:9199",
				NEXT_PUBLIC_FIREBASE_STORAGE_EMULATOR_HOST: "worker.ts.net:9299",
				NEXT_PUBLIC_FIREBASE_FUNCTIONS_EMULATOR_HOST: "worker.ts.net:5101",
				// Not emulated: still where nothing answers.
				NEXT_PUBLIC_FIREBASE_DATABASE_EMULATOR_HOST: "127.0.0.1:9",
			});
			expect(
				JSON.parse(vars.NEXT_PUBLIC_FIREBASE_CONFIG ?? "{}").authDomain,
			).toBe("worker.ts.net");
		});

		it("with reachable and no BUNCARGO_URL_HOST, keeps the browser's variables on loopback", () => {
			delete process.env.BUNCARGO_URL_HOST;
			const vars = withOptions({ reachable: true }).buildEnvVars() as Record<
				string,
				string
			>;
			expect(vars.NEXT_PUBLIC_FIRESTORE_EMULATOR_HOST).toBe("127.0.0.1:8180");
			expect(
				JSON.parse(vars.NEXT_PUBLIC_FIREBASE_CONFIG ?? "{}").authDomain,
			).toBe("localhost");
		});
	});

	it("writes the copy of firebase.json the CLI is started on", () => {
		const env = createDevEnvironment(config, { root });
		const file = env.generatedFiles?.find(
			(entry) => entry.path === "firebase.buncargo.json",
		);
		expect(file?.gitignore).toBe(true);
		const rendered = JSON.parse(
			file?.render({
				ports: env.ports as Record<string, number>,
			} as GeneratedFileContext) ?? "{}",
		);
		expect(rendered.emulators.firestore.port).toBe(8180);
		expect(rendered.emulators.ui.port).toBe(env.ports.firebase);
	});

	it("gives the suite a short temp dir of its own, where the hub announces itself", () => {
		const env = createDevEnvironment(config, { root });
		const dir = (env.buildAppEnvVars("firebase") as Record<string, string>)
			.TMPDIR;
		expect(dir).toBe(emulatorTmpDir(root));
		expect(emulatorTmpDir(join(root, "another-worktree"))).not.toBe(dir);
		expect(env.buildAppEnvVars("web")).not.toHaveProperty("TMPDIR");
		// The Functions emulator's socket, which macOS cuts off past 103 bytes
		// however deep the checkout is.
		const socket = join(
			emulatorTmpDir(join(root, ".claude", "worktrees", "x".repeat(80))),
			`fire_emu_${"0".repeat(16)}.sock`,
		);
		expect(Buffer.byteLength(socket)).toBeLessThan(104);

		// When TMPDIR itself is too long to leave room for the socket, fall back
		// to /tmp. Without the preload's own folder for temp folders.
		withEnv(
			{
				BUNCARGO_TEMP_PARENTS: undefined,
				TMPDIR: `/tmp/${"sandbox-".repeat(12)}`,
			},
			() => {
				const fallbackDir = emulatorTmpDir(root);
				expect(fallbackDir.startsWith("/tmp/bcfb-")).toBe(true);
				expect(
					Buffer.byteLength(
						join(fallbackDir, `fire_emu_${"0".repeat(16)}.sock`),
					),
				).toBeLessThan(104);
			},
		);
	});

	it("removes a hub locator a killed suite left, and keeps a live one's", async () => {
		const checkout = join(root, "hub-locator-checkout");
		const dir = emulatorTmpDir(checkout);
		mkdirSync(dir, { recursive: true });
		try {
			const dead = Bun.spawnSync(["true"]).pid;
			const stale = join(dir, "hub-demo.json");
			const live = join(dir, "hub-live.json");
			writeFileSync(stale, JSON.stringify({ port: 4400, pid: dead }));
			writeFileSync(live, JSON.stringify({ port: 4401, pid: process.pid }));

			await firebase().beforeApp?.("firebase", { root: checkout } as never);

			expect(existsSync(stale)).toBe(false);
			expect(existsSync(live)).toBe(true);
		} finally {
			removeTempDir(dir);
		}
	});

	it("starts the CLI directly with exec and removes pid-less hub locators and dead workers' sockets in JS", async () => {
		const env = createDevEnvironment(config, { root });
		const command = String(env.apps.firebase?.devCommand);
		expect(command.startsWith("exec ")).toBe(true);
		expect(command).toContain("emulators:start");
		expect(command).not.toContain("find ");

		const dir = emulatorTmpDir(root);
		mkdirSync(dir, { recursive: true });
		const project = /--project '?([^' ]+)/.exec(command)?.[1];
		const locator = join(dir, `hub-${project}.json`);
		const socket = join(dir, `fire_emu_${"a".repeat(16)}.sock`);
		const integration = env.integrations?.find((i) => i.name === "firebase");
		try {
			// What 13.31.1 writes: nothing tells a dead hub's from a live one's.
			writeFileSync(
				locator,
				JSON.stringify({
					version: "13.31.1",
					origins: ["http://127.0.0.1:4400"],
				}),
			);
			// A dead function worker's socket, which no suite removes.
			writeFileSync(socket, "");

			await integration?.beforeApp?.("firebase", { root } as never, {
				respawn: true,
			});

			expect(existsSync(locator)).toBe(false);
			expect(existsSync(socket)).toBe(false);
		} finally {
			rmSync(locator, { force: true });
			rmSync(socket, { force: true });
		}
	});

	it("sets NODE_COMPILE_CACHE under ~/.buncargo/cache/node-compile unless already configured", () => {
		const env = createDevEnvironment(config, { root });
		const integration = env.integrations?.find((i) => i.name === "firebase");
		const appConfig = env.apps.firebase;
		if (!appConfig) throw new Error("expected firebase app");
		withEnv(
			{ NODE_COMPILE_CACHE: undefined, NODE_DISABLE_COMPILE_CACHE: undefined },
			() => {
				const appEnv = integration?.appEnv?.({
					name: "firebase",
					config: appConfig,
					port: env.ports.firebase,
					root,
					workspaceId: env.workspaceId,
				});
				expect(appEnv?.NODE_COMPILE_CACHE).toEndWith(
					join(".buncargo", "cache", "node-compile"),
				);
			},
		);
		withEnv({ NODE_COMPILE_CACHE: "/custom/cache" }, () => {
			const appEnv = integration?.appEnv?.({
				name: "firebase",
				config: appConfig,
				port: env.ports.firebase,
				root,
				workspaceId: env.workspaceId,
			});
			expect(appEnv?.NODE_COMPILE_CACHE).toBeUndefined();
		});
		withEnv(
			{ NODE_COMPILE_CACHE: undefined, NODE_DISABLE_COMPILE_CACHE: "1" },
			() => {
				const appEnv = integration?.appEnv?.({
					name: "firebase",
					config: appConfig,
					port: env.ports.firebase,
					root,
					workspaceId: env.workspaceId,
				});
				expect(appEnv?.NODE_COMPILE_CACHE).toBeUndefined();
			},
		);
	});

	it("skips redundant functionsBuild when watched inputs match the build stamp and output exists", async () => {
		const checkout = tempDir("buncargo-fb-build-stamp-");
		mkdirSync(join(checkout, "functions", "src"), { recursive: true });
		mkdirSync(join(checkout, "functions", "lib"), { recursive: true });
		writeFileSync(
			join(checkout, "firebase.json"),
			JSON.stringify({
				functions: { source: "functions/lib" },
				emulators: {
					ui: { port: 4000 },
					functions: { port: 5001 },
				},
			}),
		);
		writeFileSync(
			join(checkout, "functions", "src", "index.ts"),
			"export const a = 1;\n",
		);

		let buildCalls = 0;
		const integration = firebase({
			functionsBuild: {
				command: "build-functions",
				watch: { paths: ["functions/src"] },
			},
		});
		const cfg = defineDevConfig({
			projectPrefix: "fbstamp",
			services: {},
			integrations: [integration],
		});
		const env = createDevEnvironment(cfg, { root: checkout });
		const active = env.integrations?.find((i) => i.name === "firebase");
		const mockCtx = {
			root: checkout,
			exec: async () => {
				buildCalls += 1;
				writeFileSync(join(checkout, "functions", "lib", "index.js"), "ok");
				return { exitCode: 0, stdout: "", stderr: "" };
			},
		} as never;

		// 1st start builds and writes stamp.
		await active?.beforeApp?.("firebase", mockCtx);
		expect(buildCalls).toBe(1);

		// 2nd start with unchanged source and existing output skips build.
		await active?.beforeApp?.("firebase", mockCtx);
		expect(buildCalls).toBe(1);

		// Changing a watched source file triggers a rebuild.
		writeFileSync(
			join(checkout, "functions", "src", "index.ts"),
			"export const a = 2;\n",
		);
		await active?.beforeApp?.("firebase", mockCtx);
		expect(buildCalls).toBe(2);

		// Removing built output triggers a rebuild even if sources didn't change.
		rmSync(join(checkout, "functions", "lib", "index.js"));
		await active?.beforeApp?.("firebase", mockCtx);
		expect(buildCalls).toBe(3);
	});

	it("surfaces Failed to load function definition from source as a non-ready failure in onAppReady", async () => {
		const env = createDevEnvironment(config, { root });
		const integration = env.integrations?.find((i) => i.name === "firebase");
		const fbApp = env.apps.firebase;
		if (!fbApp) throw new Error("expected firebase app");
		const hookCtx = { root, ports: env.ports } as never;

		await integration?.beforeApp?.("firebase", hookCtx, { respawn: true });
		await integration?.hooks?.onCapture?.(
			{
				app: "firebase",
				name: "firebaseFunctionsLoadFailed",
				value:
					"functions: Failed to load function definition from source: SyntaxError: bad export",
			},
			hookCtx,
		);

		await expect(
			integration?.onAppReady?.({
				name: "firebase",
				config: fbApp,
				port: env.ports.firebase,
				ports: env.ports,
				urls: env.urls,
				loopbackUrls: env.loopbackUrls,
				root,
				workspaceId: env.workspaceId,
				watch: false,
				step: () => {},
				restart: async () => false,
			}),
		).rejects.toThrow(/Firebase Functions failed to load/);

		// A subsequent successful load clears the failure.
		await integration?.hooks?.onCapture?.(
			{
				app: "firebase",
				name: "firebaseFunctionsLoadFailed",
				value:
					"functions: Failed to load function definition from source: transient",
			},
			hookCtx,
		);
		await integration?.hooks?.onCapture?.(
			{
				app: "firebase",
				name: "firebaseFunctionsLoaded",
				value: "functions: Loaded functions definitions from source: hello",
			},
			hookCtx,
		);
		await expect(
			integration?.onAppReady?.({
				name: "firebase",
				config: fbApp,
				port: env.ports.firebase,
				ports: env.ports,
				urls: env.urls,
				loopbackUrls: env.loopbackUrls,
				root,
				workspaceId: env.workspaceId,
				watch: false,
				step: () => {},
				restart: async () => false,
			}),
		).resolves.toBeUndefined();
	});

	it("triggers early Pub/Sub topic provisioning on firebasePubsubReady capture before onAppReady", async () => {
		const checkout = tempDir("buncargo-fb-early-pubsub-");
		const provisioned: string[] = [];
		const allProvisioned = Promise.withResolvers<void>();
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				if (req.method === "PUT") {
					const topic = new URL(req.url).pathname.split("/").pop() ?? "";
					provisioned.push(topic);
					if (provisioned.length === 2) allProvisioned.resolve();
				}
				return new Response("{}", { status: 200 });
			},
		});
		try {
			writeFileSync(
				join(checkout, "firebase.json"),
				JSON.stringify({
					emulators: {
						ui: { port: 4000 },
						pubsub: { port: server.port },
					},
				}),
			);
			const cfg = defineDevConfig({
				projectPrefix: "fbearly",
				services: {},
				integrations: [
					firebase({
						projectId: "demo-early",
						pubsubTopics: ["orders", "emails"],
					}),
				],
			});
			const env = createDevEnvironment(cfg, { root: checkout });
			const integration = env.integrations?.find((i) => i.name === "firebase");
			// Pass base anchor port (4000) so offset is 0 and pubsub port matches `server.port`.
			const ports = { firebase: 4000 };
			await integration?.hooks?.onCapture?.(
				{
					app: "firebase",
					name: "firebasePubsubReady",
					value: "pubsub: Pub/Sub Emulator logging to pubsub-debug.log",
				},
				{ root: checkout, ports } as never,
			);

			// Provisioning completes in the background BEFORE onAppReady is even called.
			await allProvisioned.promise;
			expect(provisioned.sort()).toEqual(["emails", "orders"]);

			// onAppReady awaits the already-finished early promise without duplicating requests.
			const fbApp = (
				env.apps as Record<string, (typeof env.apps)[keyof typeof env.apps]>
			).firebase;
			if (!fbApp) throw new Error("expected firebase app");
			await integration?.onAppReady?.({
				name: "firebase",
				config: fbApp,
				port: 4000,
				ports,
				urls: env.urls,
				loopbackUrls: env.loopbackUrls,
				root: checkout,
				workspaceId: env.workspaceId,
				watch: false,
				step: () => {},
				restart: async () => false,
			});
			expect(provisioned).toHaveLength(2);
		} finally {
			await server.stop(true);
		}
	});

	// The early pass ended without an error, so nothing created the topics.
	it("creates the topics once ready when the early pass gave up on Pub/Sub's port", async () => {
		const checkout = tempDir("buncargo-fb-late-pubsub-");
		const [port] = freePorts(1);
		writeFileSync(
			join(checkout, "firebase.json"),
			JSON.stringify({ emulators: { pubsub: { port } } }),
		);
		const integration = firebase({
			projectId: "demo-late",
			pubsubTopics: ["orders"],
		});
		const env = createDevEnvironment(
			{ projectPrefix: "fblate", services: {}, integrations: [integration] },
			{ root: checkout },
		);
		const fbApp = env.apps.firebase;
		if (!fbApp) throw new Error("expected firebase app");
		// The base anchor port: offset 0, so Pub/Sub is on `port`.
		const ports = { firebase: 4000 };

		// A minute passes once the early pass has started on the closed port.
		const now = performance.now.bind(performance);
		const gaveUp = Promise.withResolvers<void>();
		let passed = 0;
		const clock = spyOn(performance, "now").mockImplementation(() => {
			if (passed > 0) gaveUp.resolve();
			return now() + passed;
		});
		const created: string[] = [];
		let server: ReturnType<typeof Bun.serve> | undefined;
		try {
			await integration.hooks?.onCapture?.(
				{ app: "firebase", name: "firebasePubsubReady", value: "" },
				{ root: checkout, ports } as never,
			);
			passed = 60_000;
			await gaveUp.promise;
			server = Bun.serve({
				hostname: "127.0.0.1",
				port,
				fetch(req) {
					created.push(new URL(req.url).pathname.split("/").at(-1) ?? "");
					return new Response("{}");
				},
			});
			await integration.onAppReady?.({
				name: "firebase",
				config: fbApp,
				port: 4000,
				ports,
				urls: env.urls,
				loopbackUrls: env.loopbackUrls,
				root: checkout,
				workspaceId: env.workspaceId,
				step: () => {},
				restart: async () => false,
			});
			expect(created).toEqual(["orders"]);
		} finally {
			clock.mockRestore();
			await server?.stop(true);
		}
	});

	it("sends the suite SIGTERM again once it starts shutting down, after its export", () => {
		const env = createDevEnvironment(config, { root });
		const app = env.apps.firebase;
		expect(app?.stopDescendants).toBe(true);
		expect(app?.stopGraceMs).toBe(60_000);
		const stopAgain = app?.stopAgain;
		// Above firebase-tools' 100 ms window for a repeated signal.
		expect(stopAgain?.afterMs).toBeGreaterThan(100);
		// firebase-tools 13 to 15 log it from `cleanShutdown`, after `onExit`'s export.
		expect(
			stopAgain?.pattern.test("i  emulators: Shutting down emulators."),
		).toBe(true);
		expect(
			stopAgain?.pattern.test(
				"i  emulators: Received SIGTERM for the first time. Starting a clean shutdown.",
			),
		).toBe(false);
		expect(stopAgain?.pattern.test("i  Export complete")).toBe(false);

		const waits = createDevEnvironment(
			{ ...config, integrations: [firebase({ stopAgainAfterMs: false })] },
			{ root },
		);
		expect(waits.apps.firebase?.stopAgain).toBeUndefined();
		// Inside firebase-tools' 100 ms window the second signal is ignored.
		expect(() => firebase({ stopAgainAfterMs: 50 })).toThrow(
			"must be 100 or more",
		);
	});

	it("claims every port the suite listens on with the checkout's block", () => {
		const env = createDevEnvironment(config, { root });
		// The UI is the app's own port; the rest move with it.
		expect(env.apps.firebase?.extraPorts).toEqual([
			9099, 5001, 8080, 9199, 4400, 4500, 9150, 9299, 9499,
		]);
	});

	it("runs as .firebaserc's project, or the one given", () => {
		writeFileSync(
			join(root, ".firebaserc"),
			JSON.stringify({ projects: { default: "my-app-dev" } }),
		);
		try {
			const fromRc = createDevEnvironment(config, { root });
			expect(fromRc.apps.firebase?.devCommand).toContain(
				"--project my-app-dev",
			);
			const given = createDevEnvironment(
				{ ...config, integrations: [firebase({ projectId: "demo-x" })] },
				{ root },
			);
			expect(given.buildEnvVars()).toMatchObject({
				FIREBASE_PROJECT_ID: "demo-x",
			});
		} finally {
			rmSync(join(root, ".firebaserc"));
		}
	});

	it("starts empty every time without persistence", () => {
		const env = createDevEnvironment(
			{ ...config, integrations: [firebase({ persist: false })] },
			{ root },
		);
		expect(env.apps.firebase?.devCommand).not.toContain("--import");
	});

	it("lets the config's own env and app win over the integration's", () => {
		const env = createDevEnvironment(
			{
				...config,
				apps: {
					...config.apps,
					firebase: { port: 4000, devCommand: "my-emulators" },
				},
				env: () => ({ FIRESTORE_EMULATOR_HOST: "elsewhere:1" }),
			},
			{ root },
		);
		expect(env.apps.firebase?.devCommand).toBe("my-emulators");
		expect(env.buildEnvVars()).toMatchObject({
			FIRESTORE_EMULATOR_HOST: "elsewhere:1",
		});
	});

	it("supports a custom configFile and writes firebase.buncargo.json beside it", () => {
		const customDir = join(root, "custom-fb");
		mkdirSync(join(customDir, "configs"), { recursive: true });
		writeFileSync(
			join(customDir, "configs", "firebase.local.json"),
			JSON.stringify({
				storage: [
					{ target: "uploads", rules: "uploads.rules" },
					{ target: "default", rules: "storage.rules" },
				],
				emulators: {
					auth: { port: 9099 },
					storage: { port: 9199 },
					ui: { enabled: true, port: 4000 },
				},
			}),
		);
		writeFileSync(
			join(customDir, ".firebaserc"),
			JSON.stringify({ projects: { default: "demo-custom" } }),
		);

		try {
			const integration = firebase({
				workdir: "custom-fb",
				configFile: "configs/firebase.local.json",
			});
			const env = createDevEnvironment(
				{ ...config, integrations: [integration] },
				{ root },
			);

			expect(env.apps.firebase?.devCommand).toContain(
				"--config configs/firebase.buncargo.json --project demo-custom --only auth,storage",
			);
			const file = env.generatedFiles?.find(
				(entry) => entry.path === "custom-fb/configs/firebase.buncargo.json",
			);
			expect(file?.gitignore).toBe(true);
			const rendered = JSON.parse(
				file?.render({
					ports: env.ports as Record<string, number>,
				} as GeneratedFileContext) ?? "{}",
			);
			expect(rendered.storage).toEqual({ rules: "storage.rules" });
			expect(rendered.emulators.storage.port).toBe(9299);
			expect(
				integration.setupChecks?.some(
					(entry) => entry.name === "configs/firebase.local.json exists",
				),
			).toBe(true);
		} finally {
			rmSync(customDir, { recursive: true, force: true });
		}
	});

	describe("javaHeap", () => {
		const JVM_OPTION_VARIABLES = [
			"JAVA_TOOL_OPTIONS",
			"JDK_JAVA_OPTIONS",
			"_JAVA_OPTIONS",
			"JAVA_OPTS",
			"JAVA_HOME",
		] as const;
		// Unset for each test, which may set them freely.
		useEnv(
			Object.fromEntries(JVM_OPTION_VARIABLES.map((key) => [key, undefined])),
		);

		/** `java` as firebase-tools starts the Firestore, Database and Storage emulators. */
		function runJava(env: Record<string, string>) {
			const java = Bun.spawnSync(["java", "-XX:+PrintFlagsFinal", "-version"], {
				env,
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(java.exitCode).toBe(0);
			const maxHeap = /MaxHeapSize\s+=\s+(\d+)/.exec(java.stdout.toString());
			return { stderr: java.stderr.toString(), maxHeap: Number(maxHeap?.[1]) };
		}

		it("passes the heap as an argument, so the JVM prints nothing", () => {
			if (!lookupOnPath("java") || process.platform === "win32") return;
			const env = createDevEnvironment(
				{ ...config, integrations: [firebase({ javaHeap: "1g" })] },
				{ root },
			);
			const appEnv = env.buildAppEnvVars("firebase");
			expect(env.buildAppEnvVars("web")).not.toHaveProperty("PATH");

			const java = runJava(appEnv);
			// The Storage emulator's rules runtime reports any stderr as an error.
			expect(java.stderr).not.toContain("Picked up");
			expect(java.maxHeap).toBe(1024 ** 3);
		});

		it("leaves the heap to a JVM option variable that sets one, the app's own env included", () => {
			if (!lookupOnPath("java") || process.platform === "win32") return;
			const env = createDevEnvironment(
				{ ...config, integrations: [firebase({ javaHeap: "1g" })] },
				{ root },
			);
			const appEnv = env.buildAppEnvVars("firebase");
			const java = runJava({ ...appEnv, JDK_JAVA_OPTIONS: "-Xmx2g" });
			expect(java.maxHeap).toBe(2 * 1024 ** 3);
		});

		it("selects per-emulator heaps and tuning flags in the java shim, respecting overrides", () => {
			if (process.platform === "win32") return;
			const fakeBin = tempDir("buncargo-fake-java-");
			fakeBinary(fakeBin, "java", 'echo "$*"\n');
			const envPath = `${fakeBin}:${process.env.PATH ?? ""}`;

			const runFakeJava = (
				options: Parameters<typeof firebase>[0],
				args: string[],
				extraEnv: Record<string, string> = {},
			) => {
				const env = createDevEnvironment(
					{ ...config, integrations: [firebase(options)] },
					{ root },
				);
				const appEnv = env.buildAppEnvVars("firebase") as Record<
					string,
					string
				>;
				const shimPath = appEnv.PATH ?? envPath;
				const result = Bun.spawnSync(["java", ...args], {
					env: { ...appEnv, PATH: shimPath, ...extraEnv },
					stdout: "pipe",
					stderr: "pipe",
				});
				expect(result.exitCode).toBe(0);
				return result.stdout.toString().trim();
			};

			withEnv({ PATH: envPath }, () => {
				expect(
					runFakeJava({ javaHeap: "auto" }, [
						"-jar",
						"cloud-firestore-emulator-v1.19.7.jar",
						"--port",
						"8080",
					]),
				).toMatch(
					/^-Xmx[12]g -XX:ActiveProcessorCount=2 -XX:TieredStopAtLevel=1 -jar cloud-firestore-emulator-v1\.19\.7\.jar --port 8080$/,
				);
				expect(
					runFakeJava({ javaHeap: "auto" }, [
						"-jar",
						"pubsub-emulator-0.8.14.jar",
					]),
				).toBe(
					"-Xmx512m -XX:ActiveProcessorCount=2 -XX:TieredStopAtLevel=1 -jar pubsub-emulator-0.8.14.jar",
				);
				expect(
					runFakeJava({ javaHeap: "auto" }, [
						"-jar",
						"cloud-storage-rules-runtime-v1.1.3.jar",
					]),
				).toBe(
					"-Xmx512m -XX:ActiveProcessorCount=2 -XX:TieredStopAtLevel=1 -jar cloud-storage-rules-runtime-v1.1.3.jar",
				);
				expect(
					runFakeJava({ javaHeap: "auto" }, [
						"-jar",
						"firebase-database-emulator-v4.11.0.jar",
					]),
				).toBe(
					"-Xmx512m -XX:ActiveProcessorCount=2 -XX:TieredStopAtLevel=1 -jar firebase-database-emulator-v4.11.0.jar",
				);

				// Per-emulator heap config + custom flags + opt-out.
				expect(
					runFakeJava(
						{
							javaHeap: { firestore: "3g", pubsub: "256m" },
							javaFlags: ["-XX:+UseSerialGC"],
						},
						["-jar", "cloud-firestore-emulator-v1.19.7.jar"],
					),
				).toBe(
					"-Xmx3g -XX:+UseSerialGC -jar cloud-firestore-emulator-v1.19.7.jar",
				);
				expect(
					runFakeJava(
						{
							javaHeap: { firestore: "3g", pubsub: "256m" },
							javaFlags: false,
						},
						["-jar", "pubsub-emulator-0.8.14.jar"],
					),
				).toBe("-Xmx256m -jar pubsub-emulator-0.8.14.jar");

				// Caller option variables and explicit arguments beat shim defaults.
				expect(
					runFakeJava(
						{ javaHeap: "auto" },
						["-jar", "pubsub-emulator-0.8.14.jar"],
						{ JDK_JAVA_OPTIONS: "-XX:ActiveProcessorCount=6" },
					),
				).toBe(
					"-Xmx512m -XX:TieredStopAtLevel=1 -jar pubsub-emulator-0.8.14.jar",
				);
				expect(
					runFakeJava({ javaHeap: "auto" }, [
						"-Xmx4g",
						"-XX:TieredStopAtLevel=4",
						"-jar",
						"pubsub-emulator-0.8.14.jar",
					]),
				).toBe(
					"-XX:ActiveProcessorCount=2 -Xmx4g -XX:TieredStopAtLevel=4 -jar pubsub-emulator-0.8.14.jar",
				);
			});
		});

		it("gives the Pub/Sub emulator the heap and tuning flags only where its launcher skips the shim", () => {
			const env = createDevEnvironment(
				{ ...config, integrations: [firebase({ javaHeap: "1g" })] },
				{ root },
			);
			const pubsubOpts = () =>
				(env.buildAppEnvVars("firebase") as Record<string, string>)
					.CLOUD_PUBSUB_EMULATOR_OPTS;
			// Without `JAVA_HOME` it runs `java` from PATH: the shim.
			expect(pubsubOpts()).toBeUndefined();

			const javaHome = tempDir("buncargo-java-home-");
			mkdirSync(join(javaHome, "bin"));
			writeFileSync(join(javaHome, "bin", "java"), "");
			process.env.JAVA_HOME = javaHome;
			expect(pubsubOpts()).toBe(`-Xmx1g ${DEFAULT_JVM_FLAGS.join(" ")}`);

			// `"auto"` caps Pub/Sub at 512m even on large machines.
			const autoEnv = createDevEnvironment(
				{ ...config, integrations: [firebase({ javaHeap: "auto" })] },
				{ root },
			);
			expect(
				(autoEnv.buildAppEnvVars("firebase") as Record<string, string>)
					.CLOUD_PUBSUB_EMULATOR_OPTS,
			).toBe(`-Xmx512m ${DEFAULT_JVM_FLAGS.join(" ")}`);

			// A heap the user's options set wins: ours would follow
			// `JAVA_OPTS` on its command line and override it.
			process.env.JAVA_OPTS = "-Xmx2g";
			expect(pubsubOpts()).toBe(DEFAULT_JVM_FLAGS.join(" "));
			delete process.env.JAVA_OPTS;
			process.env.JAVA_TOOL_OPTIONS = "-Xms1g -Xmx2g";
			expect(pubsubOpts()).toBe(DEFAULT_JVM_FLAGS.join(" "));

			// Opting out of javaFlags leaves CLOUD_PUBSUB_EMULATOR_OPTS unset when heap is already set.
			const noFlagsEnv = createDevEnvironment(
				{
					...config,
					integrations: [firebase({ javaHeap: "1g", javaFlags: false })],
				},
				{ root },
			);
			expect(
				(noFlagsEnv.buildAppEnvVars("firebase") as Record<string, string>)
					.CLOUD_PUBSUB_EMULATOR_OPTS,
			).toBeUndefined();
		});
	});

	it("isolates Google credentials by default for demo-* projects across firebase, sibling apps, and exportEnv", async () => {
		const demoEnv = createDevEnvironment(config, { root });
		expect(demoEnv.buildAppEnvVars("firebase")).toMatchObject({
			GOOGLE_APPLICATION_CREDENTIALS: "",
			CLOUDSDK_CONFIG: emulatorCloudSdkDir(emulatorTmpDir(root)),
		});
		expect(demoEnv.buildAppEnvVars("web")).toMatchObject({
			GOOGLE_APPLICATION_CREDENTIALS: "",
			CLOUDSDK_CONFIG: emulatorCloudSdkDir(emulatorTmpDir(root)),
		});
		const demoIntegration = firebase();
		createDevEnvironment(
			{ ...config, integrations: [demoIntegration] },
			{ root },
		);
		expect(
			demoIntegration.exportEnv?.({
				root,
				ports: demoEnv.ports,
				selectedApps: ["firebase", "web"],
			} as never),
		).toMatchObject({
			GOOGLE_APPLICATION_CREDENTIALS: "",
			CLOUDSDK_CONFIG: emulatorCloudSdkDir(emulatorTmpDir(root)),
		});

		// Explicit opt-out on demo-* project.
		const demoUnisolated = createDevEnvironment(
			{ ...config, integrations: [firebase({ isolateCredentials: false })] },
			{ root },
		);
		expect(demoUnisolated.buildAppEnvVars("firebase")).not.toHaveProperty(
			"GOOGLE_APPLICATION_CREDENTIALS",
		);
		expect(demoUnisolated.buildAppEnvVars("web")).not.toHaveProperty(
			"GOOGLE_APPLICATION_CREDENTIALS",
		);
		expect(demoUnisolated.buildAppEnvVars("firebase")).not.toHaveProperty(
			"CLOUDSDK_CONFIG",
		);

		// Non-demo project does not isolate by default, unless explicitly opted in.
		const realDefault = createDevEnvironment(
			{ ...config, integrations: [firebase({ projectId: "myapp-dev" })] },
			{ root },
		);
		expect(realDefault.buildAppEnvVars("firebase")).not.toHaveProperty(
			"GOOGLE_APPLICATION_CREDENTIALS",
		);
		expect(realDefault.buildAppEnvVars("web")).not.toHaveProperty(
			"CLOUDSDK_CONFIG",
		);

		const realIsolated = createDevEnvironment(
			{
				...config,
				integrations: [
					firebase({ projectId: "myapp-dev", isolateCredentials: true }),
				],
			},
			{ root },
		);
		expect(realIsolated.buildAppEnvVars("firebase")).toMatchObject({
			GOOGLE_APPLICATION_CREDENTIALS: "",
			CLOUDSDK_CONFIG: emulatorCloudSdkDir(emulatorTmpDir(root)),
		});
		expect(realIsolated.buildAppEnvVars("web")).toMatchObject({
			GOOGLE_APPLICATION_CREDENTIALS: "",
			CLOUDSDK_CONFIG: emulatorCloudSdkDir(emulatorTmpDir(root)),
		});

		// beforeServers creates the empty CLOUDSDK_CONFIG directory when isolating.
		const checkout = join(root, "gcloud-isolation-checkout");
		const tmpDir = emulatorTmpDir(checkout);
		try {
			const integration = firebase({ projectId: "demo-isolated" });
			await integration.beforeApp?.("firebase", { root: checkout } as never);
			expect(existsSync(emulatorCloudSdkDir(tmpDir))).toBe(true);
		} finally {
			removeTempDir(tmpDir);
		}
	});

	it("omits emulator env, credential isolation, and checks when an active profile excludes firebase", async () => {
		const profiledConfig = defineDevConfig({
			projectPrefix: "fbprofile",
			services: {},
			integrations: [
				firebase({
					publicEnvPrefix: "NEXT_PUBLIC_",
				}),
			],
			apps: {
				web: { port: 3000, devCommand: "echo web" },
			},
			profiles: {
				local: { apps: ["firebase", "web"] },
				cloud: { apps: ["web"] },
				"local-fast": {
					apps: ["firebase", "web"],
					integrations: [
						firebase({
							emulators: ["auth", "firestore"],
							publicEnvPrefix: "NEXT_PUBLIC_",
						}),
					],
				},
			},
		});

		const localEnv = createDevEnvironment(profiledConfig, {
			root,
			profile: "local",
		});
		expect(localEnv.buildEnvVars()).toHaveProperty("FIRESTORE_EMULATOR_HOST");
		expect(localEnv.buildAppEnvVars("web")).toHaveProperty(
			"GOOGLE_APPLICATION_CREDENTIALS",
			"",
		);

		const cloudEnv = createDevEnvironment(profiledConfig, {
			root,
			profile: "cloud",
		});
		expect(cloudEnv.buildEnvVars()).not.toHaveProperty(
			"FIRESTORE_EMULATOR_HOST",
		);
		expect(cloudEnv.buildEnvVars()).not.toHaveProperty(
			"NEXT_PUBLIC_FIRESTORE_EMULATOR_HOST",
		);
		expect(cloudEnv.buildAppEnvVars("web")).not.toHaveProperty(
			"GOOGLE_APPLICATION_CREDENTIALS",
		);

		// Profile-level integration override drops functions emulator for local-fast.
		const fastEnv = createDevEnvironment(profiledConfig, {
			root,
			profile: "local-fast",
		}) as unknown as AnyDevEnvironment;
		expect(fastEnv.apps.firebase?.devCommand).toContain(
			"--only auth,firestore",
		);
		expect(fastEnv.apps.firebase?.devCommand).not.toContain("functions");
		// Not started: sent where nothing answers, never to another checkout's 5001.
		expect(fastEnv.buildEnvVars()).toHaveProperty(
			"FIREBASE_FUNCTIONS_EMULATOR_HOST",
			"127.0.0.1:9",
		);

		// describe() also stays empty when activeApps excludes firebase.
		const gatedIntegration = firebase();
		createDevEnvironment(
			{
				projectPrefix: "fbdesc",
				services: {},
				integrations: [gatedIntegration],
				apps: { web: { port: 3000, devCommand: "echo web" } },
			},
			{ root },
		);
		expect(
			gatedIntegration.describe?.({
				root,
				ports: {},
				urls: {},
				loopbackUrls: {},
				activeApps: new Set(["web"]),
			} as never),
		).toEqual({});
	});

	it("validates and resolves profiles that add firebase() when the base config has no firebase()", () => {
		const baseNoFirebase = defineDevConfig({
			projectPrefix: "fbadded",
			services: {},
			apps: {
				web: { port: 3000, devCommand: "echo web" },
			},
			profiles: {
				emulators: {
					integrations: [firebase({ emulators: ["auth", "firestore"] })],
					apps: ["firebase", "web"],
				},
			},
		});

		const env = createDevEnvironment(baseNoFirebase, {
			root,
			profile: "emulators",
		}) as unknown as AnyDevEnvironment;
		expect(env.apps.firebase).toBeDefined();
		expect(env.buildEnvVars()).toHaveProperty("FIRESTORE_EMULATOR_HOST");

		const prevCwd = process.cwd();
		process.chdir(root);
		try {
			expect(
				getEnvVar(baseNoFirebase as unknown as DevConfig, "FIREBASE_PORT", {
					profile: "emulators",
				}),
			).toBe(4100);
			expect(
				getEnvVar(baseNoFirebase as unknown as DevConfig, "FIREBASE_PORT"),
			).toBeUndefined();
		} finally {
			process.chdir(prevCwd);
		}
	});

	it("honors defaults: false and .infisical.json workspaceId in secretScopes()", () => {
		const scopeRoot = tempDir("buncargo-fb-scopes-");
		writeFileSync(
			join(scopeRoot, "firebase.json"),
			JSON.stringify({ functions: { source: "functions" } }),
		);
		writeFileSync(
			join(scopeRoot, ".infisical.json"),
			JSON.stringify({ workspaceId: "ws-fb-auto" }),
		);
		const integration = firebase({
			functionsEnv: { secrets: { path: "/functions" } },
		});
		expect(
			integration.secretScopes?.({
				selectedApps: ["firebase"],
				root: scopeRoot,
				defaults: false,
			}),
		).toEqual([]);
		expect(
			integration.secretScopes?.({
				selectedApps: ["firebase"],
				root: scopeRoot,
				defaults: undefined,
			}),
		).toEqual([{ path: "/functions", projectId: "ws-fb-auto" }]);
	});

	it("clears a broken JAVA_HOME for the firebase app without touching a valid one", () => {
		const env = createDevEnvironment(config, { root });
		withEnv({ JAVA_HOME: join(root, "does-not-exist-jdk") }, () => {
			expect(env.buildAppEnvVars("firebase")).toMatchObject({ JAVA_HOME: "" });
			expect(env.buildAppEnvVars("web")).not.toHaveProperty("JAVA_HOME");
		});

		const validJdk = tempDir("buncargo-fb-jdk-");
		mkdirSync(join(validJdk, "bin"));
		writeFileSync(join(validJdk, "bin", "java"), "");
		withEnv({ JAVA_HOME: validJdk }, () => {
			expect(env.buildAppEnvVars("firebase")).not.toHaveProperty("JAVA_HOME");
		});
	});

	it("renders functionsEnv on beforeServers and restores/removes it on afterServersStop", async () => {
		const fnCheckout = join(root, "fn-env-checkout");
		mkdirSync(join(fnCheckout, "functions"), { recursive: true });
		writeFileSync(
			join(fnCheckout, "firebase.json"),
			JSON.stringify({
				functions: { source: "functions" },
				emulators: {
					functions: { port: 5001 },
					ui: { enabled: true, port: 4000 },
				},
			}),
		);
		const integration = firebase({
			functionsEnv: {
				values: {
					UNLEASH_URL: "https://unleash.example.com",
					FB_PRIVATE_KEY_DEV: "secret-key",
				},
				exclude: ["FB_PRIVATE_KEY_*"],
			},
		});
		const env = createDevEnvironment(
			{
				projectPrefix: "fnenv",
				services: {},
				integrations: [integration],
				apps: {},
			},
			{ root: fnCheckout },
		);

		const envPath = join(fnCheckout, "functions", ".env");
		await integration.beforeApp?.("firebase", {
			root: fnCheckout,
			selectedApps: ["firebase"],
			ports: env.ports,
		} as never);

		expect(existsSync(envPath)).toBe(true);
		const content = readFileSync(envPath, "utf8");
		expect(content).toContain("UNLEASH_URL='https://unleash.example.com'");
		expect(content).not.toContain("FB_PRIVATE_KEY_DEV");

		await integration.hooks?.afterServersStop?.({ root: fnCheckout } as never);
		expect(existsSync(envPath)).toBe(false);
		rmSync(fnCheckout, { recursive: true, force: true });
	});

	it("restores a checkout's earlier functionsEnv when its path moves before a stop", async () => {
		const fnCheckout = join(root, "fn-env-moved");
		const writeConfig = (source: string) => {
			mkdirSync(join(fnCheckout, source), { recursive: true });
			writeFileSync(
				join(fnCheckout, "firebase.json"),
				JSON.stringify({
					functions: { source },
					emulators: { functions: { port: 5001 } },
				}),
			);
		};
		const integration = firebase({
			functionsEnv: { values: { UNLEASH_URL: "https://unleash.example.com" } },
		});
		const startRun = async () => {
			const env = createDevEnvironment(
				{
					projectPrefix: "fnmoved",
					services: {},
					integrations: [integration],
					apps: {},
				},
				{ root: fnCheckout },
			);
			await integration.beforeApp?.("firebase", {
				root: fnCheckout,
				selectedApps: ["firebase"],
				ports: env.ports,
			} as never);
		};
		const firstPath = join(fnCheckout, "functions", ".env");
		const movedPath = join(fnCheckout, "functions-next", ".env");

		try {
			writeConfig("functions");
			writeFileSync(firstPath, "USER_KEY=mine\n");
			await startRun();
			expect(readFileSync(firstPath, "utf8")).toContain("UNLEASH_URL=");

			writeConfig("functions-next");
			await startRun();
			expect(readFileSync(firstPath, "utf8")).toBe("USER_KEY=mine\n");
			expect(readFileSync(movedPath, "utf8")).toContain("UNLEASH_URL=");

			await integration.hooks?.afterServersStop?.({
				root: fnCheckout,
			} as never);
			expect(existsSync(movedPath)).toBe(false);
		} finally {
			rmSync(fnCheckout, { recursive: true, force: true });
		}
	});
});

describe("javaHeap helpers", () => {
	const GIB = 1024 ** 3;

	it("resolves auto heap to per-emulator caps (1g..2g Firestore, 512m others) and validates explicit values", () => {
		expect(resolveJavaHeapPlan(undefined, 16 * GIB)).toBeUndefined();
		expect(resolveJavaHeapPlan("   ", 16 * GIB)).toBeUndefined();
		expect(resolveJavaHeapPlan("6g", 16 * GIB)).toEqual({
			default: "6g",
			firestore: "6g",
			pubsub: "6g",
			storage: "6g",
			database: "6g",
		});
		expect(resolveJavaHeapPlan(" 2048m ", 16 * GIB)?.firestore).toBe("2048m");
		expect(resolveJavaHeapPlan("-Xmx4g", 16 * GIB)?.default).toBe("4g");
		expect(resolveJavaHeapPlan("auto", 4 * GIB)).toEqual({
			default: "1g",
			firestore: "1g",
			pubsub: "512m",
			storage: "512m",
			database: "512m",
		});
		expect(resolveJavaHeapPlan("auto", 8 * GIB)).toEqual({
			default: "2g",
			firestore: "2g",
			pubsub: "512m",
			storage: "512m",
			database: "512m",
		});
		expect(resolveJavaHeapPlan("auto", 64 * GIB)).toEqual({
			default: "2g",
			firestore: "2g",
			pubsub: "512m",
			storage: "512m",
			database: "512m",
		});
		expect(
			resolveJavaHeapPlan(
				{ firestore: "3g", pubsub: "auto", default: "1g" },
				64 * GIB,
			),
		).toEqual({
			default: "1g",
			firestore: "3g",
			pubsub: "512m",
		});
		const explicitPlan = resolveJavaHeapPlan("4g", 16 * GIB);
		const autoPlan = resolveJavaHeapPlan("auto", 64 * GIB);
		expect(explicitPlan && describeJavaHeap(explicitPlan)).toBe("4g");
		expect(autoPlan && describeJavaHeap(autoPlan)).toBe(
			"firestore=2g, pubsub=512m, storage=512m, database=512m",
		);
		expect(() => resolveJavaHeapPlan("bogus", 16 * GIB)).toThrow(
			'Invalid firebase() javaHeap "bogus"',
		);
		expect(() => resolveJavaHeapPlan("0g", 16 * GIB)).toThrow(
			'Invalid firebase() javaHeap "0g"',
		);
		expect(() => resolveJavaHeapPlan("0", 16 * GIB)).toThrow(
			'Invalid firebase() javaHeap "0"',
		);
		expect(() =>
			resolveJavaHeapPlan({ unknown: "1g" } as never, 16 * GIB),
		).toThrow('Invalid firebase() javaHeap key "unknown"');
		expect(() => firebase({ javaHeap: "not-a-size" })).toThrow(
			'Invalid firebase() javaHeap "not-a-size"',
		);
		expect(resolveJavaFlags(undefined)).toEqual(DEFAULT_JVM_FLAGS);
		expect(resolveJavaFlags(false)).toEqual([]);
		expect(resolveJavaFlags([" -XX:+UseSerialGC "])).toEqual([
			"-XX:+UseSerialGC",
		]);
		expect(() => resolveJavaFlags(["-XX:Bad Flag"])).toThrow(
			'Invalid firebase() javaFlags entry "-XX:Bad Flag"',
		);
		expect(() => firebase({ javaFlags: [""] })).toThrow(
			'Invalid firebase() javaFlags entry ""',
		);
		expect(() => resolveJavaFlags(["-Xmx4g"])).toThrow(
			"set heap sizes through javaHeap",
		);
		expect(
			describeJavaHeap({ firestore: "3g", pubsub: "512m", default: "1g" }),
		).toBe("firestore=3g, pubsub=512m, default=1g");
	});

	it("appends -Xmx and JVM flags without clobbering the user's", () => {
		expect(mergeJvmFlags(undefined, ["-Xmx6g"])).toBe("-Xmx6g");
		expect(mergeJvmFlags("-Dfile.encoding=UTF-8", ["-Xmx6g"])).toBe(
			"-Dfile.encoding=UTF-8 -Xmx6g",
		);
		// Nothing to add: the variable is left as the user set it.
		expect(mergeJvmFlags("-Xms1g -Xmx4096m", ["-Xmx6g"])).toBeUndefined();

		expect(mergeJvmFlags(undefined, DEFAULT_JVM_FLAGS)).toBe(
			"-XX:ActiveProcessorCount=2 -XX:TieredStopAtLevel=1",
		);
		expect(mergeJvmFlags("-XX:ActiveProcessorCount=4", DEFAULT_JVM_FLAGS)).toBe(
			"-XX:ActiveProcessorCount=4 -XX:TieredStopAtLevel=1",
		);
		expect(
			mergeJvmFlags(undefined, DEFAULT_JVM_FLAGS, ["-XX:TieredStopAtLevel=4"]),
		).toBe("-XX:ActiveProcessorCount=2");
		expect(
			mergeJvmFlags(undefined, ["-XX:+UseSerialGC"], ["-XX:-UseSerialGC"]),
		).toBeUndefined();
	});

	it("sees a heap set in any of the JVM's option variables", () => {
		expect(setsJavaHeap({})).toBe(false);
		expect(setsJavaHeap({ JAVA_TOOL_OPTIONS: "-Xms1g" })).toBe(false);
		expect(setsJavaHeap({ JAVA_TOOL_OPTIONS: "-Xmx4g" })).toBe(true);
		expect(setsJavaHeap({ JDK_JAVA_OPTIONS: "-Dx=1 -Xmx4g" })).toBe(true);
		expect(setsJavaHeap({ _JAVA_OPTIONS: "-Xmx4g" })).toBe(true);
	});
});

describe("requestedFunctionsNode", () => {
	it("reads functions.runtime first, then the functions' engines.node", () => {
		expect(
			requestedFunctionsNode(
				{ functions: { runtime: "nodejs22", source: "dist" } },
				{ engines: { node: "20" } },
			),
		).toEqual({ major: 22, from: 'functions.runtime "nodejs22"' });
		expect(
			requestedFunctionsNode(
				{ functions: [{ source: "functions" }] },
				{ engines: { node: ">=20" } },
			),
		).toEqual({ major: 20, from: 'engines.node ">=20"' });
		expect(requestedFunctionsNode({}, undefined)).toBeUndefined();
		expect(
			requestedFunctionsNode({ functions: { runtime: "python312" } }, {}),
		).toBeUndefined();
	});
});

describe("Cloud Functions run on the Node they ask for", () => {
	const temp = () => tempDir("buncargo-fn-node-");

	const runCheck = (projectNode: AnyDevEnvironment["projectNode"]) => {
		const root = temp();
		writeFileSync(
			join(root, "firebase.json"),
			JSON.stringify({
				functions: { source: "functions", runtime: "nodejs22" },
				emulators: { functions: { port: 5001 } },
			}),
		);
		const entry = firebaseChecks({
			configFile: "firebase.json",
			appName: "firebase",
			project: () => readFirebaseProject(root),
			workdir: () => root,
			emulators: () => ["functions"],
			dataDir: () => undefined,
		}).find(
			(item) => item.name === "Cloud Functions run on the Node they ask for",
		);
		if (!entry) throw new Error("missing the functions' Node check");
		return entry.check({
			root,
			env: { projectNode } as AnyDevEnvironment,
		} as CheckContext);
	};
	const chosen = (version: string) => ({
		pin: { spec: version.split(".")[0] ?? "", source: ".nvmrc" },
		install: { version, binDir: "/nvm/bin", manager: "nvm" as const },
	});

	it('compares the Node node: "project" chose, without spawning PATH\'s', async () => {
		expect(await runCheck(chosen("22.23.5"))).toEqual({
			ok: true,
			detail: "Node 22 (nvm)",
		});

		const outcome = await runCheck(chosen("24.17.0"));
		expect(outcome).toMatchObject({ ok: false });
		const detail = typeof outcome === "object" ? outcome.detail : "";
		expect(detail).toContain("Node 24, from nvm");
		expect(detail).toContain("Pin Node 22 in .nvmrc");
	});

	it("points at the setting when an install matches, else at the install command", () => {
		const home = temp();
		const nvm = join(home, ".nvm", "versions", "node");
		mkdirSync(join(nvm, "v24.17.0", "bin"), { recursive: true });
		writeFileSync(join(nvm, "v24.17.0", "bin", "node"), "");
		expect(functionsNodeFix(22, "off", { HOME: home }, "linux")).toBe(
			'Install it (`nvm install 22`) and pin 22 in .nvmrc, then set `node: "project"` in dev.config.ts',
		);
		// The setting is on already: never "set" it again.
		expect(functionsNodeFix(22, "unmatched", { HOME: home }, "linux")).toBe(
			"Install it (`nvm install 22`) and pin 22 in .nvmrc",
		);

		mkdirSync(join(nvm, "v22.23.5", "bin"), { recursive: true });
		writeFileSync(join(nvm, "v22.23.5", "bin", "node"), "");
		expect(functionsNodeFix(22, "off", { HOME: home }, "linux")).toBe(
			'Node 22.23.5 is installed under nvm: set `node: "project"` in dev.config.ts with 22 in .nvmrc',
		);
		expect(functionsNodeFix(22, "unmatched", { HOME: home }, "linux")).toBe(
			'Node 22.23.5 is installed under nvm: pin 22 in .nvmrc, which `node: "project"` runs the checkout on',
		);
	});
});

describe("Java version parsing and evaluation", () => {
	it("parses legacy 1.x and modern java -version outputs", () => {
		expect(
			parseJavaMajorVersion(
				'java version "1.8.0_412"\nJava(TM) SE Runtime Environment (build 1.8.0_412-b08)',
			),
		).toBe(8);
		expect(
			parseJavaMajorVersion(
				'openjdk version "11.0.24" 2024-07-16\nOpenJDK Runtime Environment',
			),
		).toBe(11);
		expect(
			parseJavaMajorVersion(
				'openjdk version "17.0.12" 2024-07-16 LTS\nOpenJDK 64-Bit Server VM',
			),
		).toBe(17);
		expect(
			parseJavaMajorVersion(
				'openjdk version "21" 2023-09-19\nOpenJDK Runtime Environment',
			),
		).toBe(21);
		expect(parseJavaMajorVersion('openjdk version "22-ea" 2024-03-19')).toBe(
			22,
		);
		expect(parseJavaMajorVersion("openjdk 21.0.5 2024-10-15")).toBe(21);
		expect(
			parseJavaMajorVersion("Unable to locate a Java Runtime."),
		).toBeUndefined();
	});

	it("fails on Java < 11 or < 21 with firebase-tools 14+, warns on 11..20 with 13.x", () => {
		expect(evaluateJavaVersion(undefined, undefined)).toMatchObject({
			ok: false,
		});
		const java8 = evaluateJavaVersion(8, "13.29.0");
		expect(java8).toMatchObject({ ok: false });
		expect(typeof java8 === "object" && java8.severity).toBeUndefined();

		const java17On14 = evaluateJavaVersion(17, "14.2.0");
		expect(java17On14).toMatchObject({ ok: false });
		expect(
			typeof java17On14 === "object" && java17On14.severity,
		).toBeUndefined();

		expect(evaluateJavaVersion(17, "13.29.1")).toMatchObject({
			ok: false,
			severity: "warning",
		});
		expect(evaluateJavaVersion(17, undefined)).toMatchObject({
			ok: false,
			severity: "warning",
		});
		expect(evaluateJavaVersion(21, "14.2.0")).toBe(true);
		expect(evaluateJavaVersion(21, "13.29.1")).toBe(true);
		expect(evaluateJavaVersion(21, undefined)).toBe(true);
	});
});

describe("firebase checks", () => {
	const check = (name: string, emulators = selectEmulators({})) => {
		const found = firebaseChecks({
			configFile: "firebase.json",
			appName: "firebase",
			project: () => readFirebaseProject(root),
			workdir: () => root,
			emulators: () => emulators,
			dataDir: () => undefined,
		}).find((entry) => entry.name === name);
		if (!found) throw new Error(`no check named ${name}`);
		return found;
	};
	// Built per test: `root` is only set once `beforeAll` has run.
	const context = () =>
		({ root, env: {} as AnyDevEnvironment }) as CheckContext;
	// Restored after each test, which may set them freely.
	useEnv(() => ({
		PATH: process.env.PATH,
		FIREBASE_EMULATORS_PATH: process.env.FIREBASE_EMULATORS_PATH,
	}));

	function writeStubJava(binDir: string, versionOutput: string): void {
		mkdirSync(binDir, { recursive: true });
		fakeBinary(binDir, "java", `echo ${JSON.stringify(versionOutput)} >&2\n`);
	}

	it("uses cliDir for the command, version checks and downloads, while keeping the project in workdir", async () => {
		const checkout = tempDir("buncargo-fb-project-");
		const cliDir = join(tempDir("buncargo-fb-tools-"), "my tools");
		const project = join(checkout, "app");
		const bin = join(cliDir, "node_modules", ".bin");
		const cache = join(checkout, "emulators");
		const local = join(project, "node_modules", ".bin");
		for (const dir of [bin, cache, local]) mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(project, "firebase.json"),
			JSON.stringify({
				emulators: { firestore: { port: 8080 }, ui: { enabled: false } },
			}),
		);
		fakeBinary(local, "firebase", "exit 1\n");
		writeStubJava(local, 'openjdk version "17.0.12"');
		process.env.PATH = local;
		process.env.FIREBASE_EMULATORS_PATH = cache;

		const integration = firebase({ workdir: "app", cliDir });
		const config: DevConfig = {
			projectPrefix: "fbcli",
			services: {},
			apps: {},
			integrations: [integration],
		};
		const env = createDevEnvironment(config, { root: checkout });
		const cmd = env.apps.firebase;
		const cliPath = join(bin, "firebase");
		expect(cmd?.cwd).toBe("app");
		expect(cmd?.devCommand).toContain(
			`'${cliPath}' emulators:start --config firebase.buncargo.json`,
		);

		const ctx = { ...context(), root: checkout, env };
		const checks = integration.setupChecks;
		const installed = checks?.find(
			(c) => c.name === "Firebase CLI is installed",
		);
		expect(await installed?.check(ctx)).toMatchObject({
			ok: false,
			detail: expect.stringContaining(cliPath),
		});
		expect(installed?.fix).toBeUndefined();

		fakeBinary(bin, "firebase", 'echo "$1" > "$FIREBASE_EMULATORS_PATH/ran"\n');
		expect(await installed?.check(ctx)).toBe(true);
		const pkg = join(cliDir, "node_modules", "firebase-tools");
		mkdirSync(pkg);
		writeFileSync(
			join(pkg, "package.json"),
			JSON.stringify({ name: "firebase-tools", version: "15.39.0" }),
		);
		const java = checks?.find((c) => c.name.startsWith("Java is installed"));
		expect(await java?.check(ctx)).toMatchObject({
			ok: false,
			detail: expect.stringContaining("15.39.0"),
		});
		const version = checks?.find((c) => c.name.includes("CLI version"));
		expect(await version?.check(ctx)).toBe(true);
		expect(existsSync(join(cache, "ran"))).toBe(false);

		const downloads = checks?.find((c) => c.name.includes("downloads"));
		expect(await downloads?.check(ctx)).toMatchObject({
			detail: expect.stringContaining(`'${cliPath}' setup:emulators:firestore`),
		});
		const fix = downloads?.fix;
		if (typeof fix !== "function") throw new Error("no downloads fix");
		await fix(ctx);
		expect(readFileSync(join(cache, "ran"), "utf8").trim()).toBe(
			"setup:emulators:firestore",
		);
	});

	it("resolves a relative cliDir per checkout and rejects a blank one", () => {
		const integration = firebase({ cliDir: "tools" });
		const config: DevConfig = {
			projectPrefix: "fbcli",
			services: {},
			apps: {},
			integrations: [integration],
		};
		for (const checkout of [root, tempDir("buncargo-another-")]) {
			const env = createDevEnvironment(config, { root: checkout });
			expect(env.apps.firebase?.devCommand).toContain(
				join(checkout, "tools", "node_modules", ".bin", "firebase"),
			);
		}
		expect(() => firebase({ cliDir: " " })).toThrow("cliDir");
	});

	it("asks for Java only when a JVM emulator runs", async () => {
		process.env.PATH = join(root, "no-bin");
		const java = "Java is installed for the Firebase emulators";
		expect(await check(java, ["auth"]).check(context())).toBe(true);
		expect(await check(java, ["firestore"]).check(context())).toMatchObject({
			ok: false,
		});
	});

	it("validates the real Java major version against firebase-tools", async () => {
		const javaCheckName = "Java is installed for the Firebase emulators";
		const caseRoot = tempDir("buncargo-fb-java-");
		const binDir = join(caseRoot, "bin");
		const pkgDir = join(caseRoot, "node_modules", "firebase-tools");
		mkdirSync(pkgDir, { recursive: true });

		const runCheck = () => {
			const entry = firebaseChecks({
				configFile: "firebase.json",
				appName: "firebase",
				project: () => readFirebaseProject(caseRoot),
				workdir: () => caseRoot,
				emulators: () => ["firestore"],
				dataDir: () => undefined,
			}).find((item) => item.name === javaCheckName);
			if (!entry) throw new Error("missing java check");
			return entry.check({
				root: caseRoot,
				env: {} as AnyDevEnvironment,
			} as CheckContext);
		};

		process.env.PATH = binDir;

		// Java 8 fails outright even on firebase-tools 13.
		writeFileSync(
			join(pkgDir, "package.json"),
			JSON.stringify({ name: "firebase-tools", version: "13.29.0" }),
		);
		writeStubJava(binDir, 'java version "1.8.0_412"');
		const res8 = await runCheck();
		expect(res8).toMatchObject({ ok: false });
		expect(typeof res8 === "object" && res8.severity).toBeUndefined();

		// Java 17 warns on firebase-tools 13.
		writeStubJava(binDir, 'openjdk version "17.0.12" 2024-07-16');
		expect(await runCheck()).toMatchObject({
			ok: false,
			severity: "warning",
		});

		// Java 17 fails on firebase-tools 14.
		writeFileSync(
			join(pkgDir, "package.json"),
			JSON.stringify({ name: "firebase-tools", version: "14.1.0" }),
		);
		const res17On14 = await runCheck();
		expect(res17On14).toMatchObject({ ok: false });
		expect(typeof res17On14 === "object" && res17On14.severity).toBeUndefined();

		// Java 21 passes on firebase-tools 14.
		writeStubJava(binDir, 'openjdk version "21.0.4" 2024-07-16');
		expect(await runCheck()).toBe(true);

		// Reads JDK `release` file without spawning `java -version` when present.
		const jdkBin = join(caseRoot, "jdk21", "bin");
		mkdirSync(jdkBin, { recursive: true });
		writeFileSync(
			join(caseRoot, "jdk21", "release"),
			'JAVA_VERSION="21.0.5"\n',
		);
		fakeBinary(jdkBin, "java", "exit 99\n");
		process.env.PATH = jdkBin;
		expect(await runCheck()).toBe(true);
	});

	it("offers to gitignore the data directory", async () => {
		const gitignored = firebaseChecks({
			configFile: "firebase.json",
			appName: "firebase",
			project: () => readFirebaseProject(root),
			workdir: () => root,
			emulators: () => [],
			dataDir: () => ".firebase-emulator-data",
		}).find((entry) => entry.name === "Firebase emulator data is gitignored");
		Bun.spawnSync(["git", "init", "-q", root]);
		expect(await gitignored?.check(context())).toMatchObject({ ok: false });
		const fix = gitignored?.fix;
		if (typeof fix !== "function") throw new Error("no fix");
		await fix(context());
		expect(await gitignored?.check(context())).toBe(true);
	});

	it("sees a `dir/` pattern as ignoring a data directory that does not exist yet", async () => {
		const gitignored = firebaseChecks({
			configFile: "firebase.json",
			appName: "firebase",
			project: () => readFirebaseProject(root),
			workdir: () => root,
			emulators: () => [],
			dataDir: () => ".firebase-emulator-data",
		}).find((entry) => entry.name === "Firebase emulator data is gitignored");
		Bun.spawnSync(["git", "init", "-q", root]);
		writeFileSync(join(root, ".gitignore"), ".firebase-emulator-data/\n");
		expect(existsSync(join(root, ".firebase-emulator-data"))).toBe(false);
		expect(await gitignored?.check(context())).toBe(true);
	});

	it("fails when firebase.json starts no emulator", async () => {
		expect(
			await check("firebase.json exists", []).check(context()),
		).toMatchObject({
			ok: false,
		});
		expect(await check("firebase.json exists", ["auth"]).check(context())).toBe(
			true,
		);
	});

	it("finds the selected emulators' downloads in the CLI's cache, and fetches the missing ones through the package manager", async () => {
		const caseRoot = tempDir("buncargo-fb-downloads-");
		const cache = join(caseRoot, "emulators");
		mkdirSync(cache);
		process.env.FIREBASE_EMULATORS_PATH = cache;
		// The CLI as `bunx --no-install firebase` finds it: names each download it fetched.
		const bin = join(caseRoot, "node_modules", ".bin");
		mkdirSync(bin, { recursive: true });
		fakeBinary(
			bin,
			"firebase",
			`name="\${1#setup:emulators:}"\ntouch "$FIREBASE_EMULATORS_PATH/$name-fetched"\n`,
		);
		writeFileSync(join(cache, "cloud-firestore-emulator-v1.19.7.jar"), "");
		const downloads = firebaseChecks({
			configFile: "firebase.json",
			project: () => readFirebaseProject(root),
			workdir: () => caseRoot,
			emulators: () => ["auth", "firestore", "pubsub", "storage"],
			dataDir: () => undefined,
			appName: "firebase",
		}).find((entry) => entry.name === "Firebase emulator downloads are cached");
		if (!downloads) throw new Error("no downloads check");
		const guard = (apps?: string[]) => ({
			enabled: true as const,
			allow: [],
			allowHostsOf: [],
			mode: "block" as const,
			...(apps ? { apps } : {}),
		});
		const open = {
			root: caseRoot,
			env: {} as AnyDevEnvironment,
		} as CheckContext;
		const guarded = { ...open, egressGuard: guard() };
		const guardedElsewhere = { ...open, egressGuard: guard(["web"]) };
		expect(await downloads.check(open)).toEqual({
			ok: false,
			severity: "warning",
			detail:
				"pubsub, storage, ui not downloaded yet (the first start downloads them); run `bunx --no-install firebase setup:emulators:pubsub && bunx --no-install firebase setup:emulators:storage && bunx --no-install firebase setup:emulators:ui`",
		});
		// Behind the guard, the CLI could not fetch them itself.
		expect(await downloads.check(guardedElsewhere)).toMatchObject({
			severity: "warning",
		});
		expect(await downloads.check(guarded)).toMatchObject({
			ok: false,
			detail: expect.stringContaining("the egress guard would refuse"),
		});
		expect(await downloads.check(guarded)).not.toHaveProperty("severity");

		const fix = downloads.fix;
		if (typeof fix !== "function") throw new Error("no fix");
		await fix(guarded);
		expect(readdirSync(cache).sort()).toEqual([
			"cloud-firestore-emulator-v1.19.7.jar",
			"pubsub-fetched",
			"storage-fetched",
			"ui-fetched",
		]);

		for (const name of [
			"pubsub-emulator-0.8.27",
			"cloud-storage-rules-runtime-v1.1.3.jar",
			"ui-v1.15.0.zip",
		])
			writeFileSync(join(cache, name), "");
		expect(await downloads.check(guarded)).toBe(true);
	});

	it("skips firebase checks when activeApps excludes firebase and uses package-manager fix hints", async () => {
		const caseRoot = tempDir("buncargo-fb-pm-");
		writeFileSync(join(caseRoot, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
		process.env.PATH = join(caseRoot, "no-bin");
		const checks = firebaseChecks({
			configFile: "firebase.json",
			project: () => readFirebaseProject(caseRoot),
			workdir: () => caseRoot,
			emulators: () => ["firestore", "pubsub"],
			dataDir: () => undefined,
			root: caseRoot,
			appName: "firebase",
		});
		// Every check passes immediately when activeApps does not include "firebase".
		const cloudCtx = {
			root: caseRoot,
			env: {} as AnyDevEnvironment,
			activeApps: new Set(["web"]),
		} as CheckContext;
		for (const entry of checks) {
			expect(await entry.check(cloudCtx)).toBe(true);
		}

		// Pub/Sub is a JVM emulator too, and the CLI check recommends pnpm add -D.
		const cliCheck = checks.find((entry) => entry.name.includes("CLI"));
		const cliResult = await cliCheck?.check({
			root: caseRoot,
			env: {} as AnyDevEnvironment,
		} as CheckContext);
		expect(cliResult).toBe(false);
		expect(cliCheck?.fix).toBe("pnpm add -D firebase-tools");

		const javaCheck = checks.find((entry) => entry.name.includes("Java"));
		const javaResult = await javaCheck?.check({
			root: caseRoot,
			env: {} as AnyDevEnvironment,
		} as CheckContext);
		expect(javaResult).toMatchObject({ ok: false });
	});

	it("ensures pubsubTopics via onAppReady against the Pub/Sub emulator", async () => {
		const created: string[] = [];
		const server = Bun.serve({
			port: 0,
			fetch(req) {
				if (req.method === "PUT") {
					created.push(new URL(req.url).pathname);
					return new Response("{}", { status: 200 });
				}
				return new Response("not found", { status: 404 });
			},
		});
		const psRoot = tempDir("buncargo-fb-pubsub-");
		const serverPort = server.port;
		if (serverPort === undefined) throw new Error("server bound no port");
		try {
			writeFileSync(
				join(psRoot, "firebase.json"),
				JSON.stringify({
					emulators: {
						ui: { enabled: true, port: 4000 },
						pubsub: { port: serverPort },
					},
				}),
			);
			const integration = firebase({
				projectId: "demo-pubsub",
				pubsubTopics: ["orders.created", "emails.send"],
			});
			const env = createDevEnvironment(
				{
					projectPrefix: "fbps",
					services: {},
					integrations: [integration],
					apps: {},
				} as DevConfig,
				{ root: psRoot },
			);
			const portOffset = (env.ports.firebase ?? 4000) - 4000;
			const adjustedServerPort = serverPort - portOffset;
			writeFileSync(
				join(psRoot, "firebase.json"),
				JSON.stringify({
					emulators: {
						ui: { enabled: true, port: 4000 },
						pubsub: { port: adjustedServerPort },
					},
				}),
			);
			const freshIntegration = firebase({
				projectId: "demo-pubsub",
				pubsubTopics: ["orders.created", "emails.send"],
			});
			const freshEnv = createDevEnvironment(
				{
					projectPrefix: "fbps",
					services: {},
					integrations: [freshIntegration],
					apps: {},
				} as DevConfig,
				{ root: psRoot },
			);
			await freshIntegration.onAppReady?.({
				name: "firebase",
				config: freshEnv.apps.firebase,
				port: freshEnv.ports.firebase,
				ports: freshEnv.ports,
				urls: freshEnv.urls,
				loopbackUrls: freshEnv.loopbackUrls,
				root: psRoot,
				workspaceId: freshEnv.workspaceId,
				step: () => {},
				restart: async () => false,
			});
			expect(created.sort()).toEqual([
				"/v1/projects/demo-pubsub/topics/emails.send",
				"/v1/projects/demo-pubsub/topics/orders.created",
			]);
		} finally {
			server.stop(true);
		}
	});

	it("activates firebase hooks and env when selected via onlyApps even if profiles.default omits it", () => {
		const env = createDevEnvironment(
			{
				projectPrefix: "fbprof",
				services: {},
				integrations: [firebase({ webConfigEnv: "FIREBASE_WEB_CONFIG" })],
				apps: {
					web: { port: 3000, devCommand: "echo web" },
				},
				profiles: {
					default: { apps: ["web"] },
					full: { apps: ["web", "firebase"] },
				},
			} as DevConfig,
			{ root, onlyApps: ["firebase"] },
		);
		const vars = env.buildEnvVars() as Record<string, string>;
		expect(vars.GOOGLE_CLOUD_PROJECT).toBe("demo-fbprof");
		expect(vars.FIREBASE_WEB_CONFIG).toBeDefined();
		expect(vars.FIRESTORE_EMULATOR_HOST).toBeDefined();
	});

	it("exports webConfigEnv, and a dead address for an emulator it does not start", () => {
		const env = createDevEnvironment(
			{
				projectPrefix: "fbheap",
				services: {},
				integrations: [
					firebase({
						javaHeap: "-Xmx4g",
						webConfigEnv: "FIREBASE_WEB_CONFIG",
					}),
				],
				apps: {},
			} as DevConfig,
			{ root },
		);
		const exported = internalsOf(env).exportedEnv({
			apps: ["firebase"],
			services: [],
		});
		expect(exported.GOOGLE_CLOUD_PROJECT).toBe("demo-fbheap");
		expect(exported.FIREBASE_WEB_CONFIG).toBeDefined();
		expect(exported.FIREBASE_DATABASE_EMULATOR_HOST).toBe("127.0.0.1:9");
	});

	it("keeps emulator download check a warning under egressGuard warn mode and clears onlyApps on withProfile", async () => {
		const warnRoot = tempDir("buncargo-fb-warn-");
		process.env.FIREBASE_EMULATORS_PATH = join(warnRoot, "cache");
		writeFileSync(
			join(warnRoot, "firebase.json"),
			JSON.stringify({
				emulators: {
					ui: { enabled: true, port: 4000 },
					firestore: { port: 8080 },
				},
			}),
		);
		const config = {
			projectPrefix: "fbwarn",
			services: {},
			integrations: [firebase({ projectId: "demo-fbwarn" })],
			profiles: {
				default: { apps: ["web"] },
				cloud: { apps: ["web"] },
			},
			apps: {
				web: { port: 3000, devCommand: "echo web" },
			},
		} as DevConfig;

		const withOnly = createDevEnvironment(config, {
			root: warnRoot,
			onlyApps: ["firebase"],
		});
		expect(internalsOf(withOnly).activeApps?.has("firebase")).toBe(true);
		const switched = internalsOf(withOnly).withProfile("cloud");
		expect(internalsOf(switched).activeApps?.has("firebase")).toBe(false);

		const dlCheck = internalsOf(withOnly).config.setupChecks?.find((c) =>
			c.name.includes("downloads"),
		);
		const warnResult = await dlCheck?.check({
			root: warnRoot,
			env: withOnly as AnyDevEnvironment,
			egressGuard: {
				enabled: true,
				mode: "warn",
				allow: [],
				allowHostsOf: [],
			},
		} as CheckContext);
		expect(warnResult).toMatchObject({ ok: false, severity: "warning" });

		const blockResult = await dlCheck?.check({
			root: warnRoot,
			env: withOnly as AnyDevEnvironment,
			egressGuard: {
				enabled: true,
				mode: "block",
				allow: [],
				allowHostsOf: [],
			},
		} as CheckContext);
		expect(blockResult).toMatchObject({ ok: false });
		expect(
			typeof blockResult === "object" && "severity" in blockResult
				? blockResult.severity
				: undefined,
		).toBeUndefined();
	});
});

describe("functionsBuild watch.paths check", () => {
	it("names a watch path that resolves to nothing from functionsBuild.cwd", async () => {
		const root = tempDir("buncargo-fb-watch-");
		mkdirSync(join(root, "libs"));
		const entry = firebaseChecks({
			configFile: "firebase.json",
			appName: "firebase",
			project: () => readFirebaseProject(root),
			workdir: () => root,
			emulators: () => ["functions"],
			dataDir: () => undefined,
			functionsBuildWatch: {
				field: "functionsBuild.watch.paths",
				paths: ["libs", "apps/functions/src"],
				cwd: undefined,
				base: "functionsBuild.cwd",
			},
		}).find((item) => item.name === "functionsBuild watch.paths exist");
		expect(entry?.severity).toBe("warning");
		expect(
			await entry?.check({
				root,
				env: {} as AnyDevEnvironment,
			} as CheckContext),
		).toEqual({
			ok: false,
			detail:
				'functionsBuild.watch.paths "apps/functions/src": apps/functions/src does not exist (relative to the root). The functions are not rebuilt when it changes.',
		});
	});
});

describe("slab port mode", () => {
	it("packs emulator ports and inspector contiguously inside a slab when portMode is slab", () => {
		const slabRoot = tempDir("buncargo-fb-slab-");
		writeFileSync(join(slabRoot, "package.json"), "{}");
		writeFileSync(
			join(slabRoot, "firebase.json"),
			JSON.stringify({
				firestore: { rules: "firestore.rules" },
				auth: {},
				pubsub: {},
				functions: { source: "functions" },
			}),
		);
		withEnv({ BUNCARGO_PORT_OFFSET: undefined }, () => {
			const config = defineDevConfig({
				projectPrefix: "fb-slab",
				services: { postgres: { port: 5432 } },
				apps: { web: { port: 3000, devCommand: "echo web" } },
				integrations: [firebase({ inspectFunctions: true })],
				options: { portMode: "slab", verbose: false },
			});
			const env = createDevEnvironment(config, {
				root: slabRoot,
			}) as AnyDevEnvironment;

			expect(env.portMode).toBe("slab");
			const base = env.portOffset;
			expect(base).toBeGreaterThanOrEqual(10_000);
			const ports = env.ports as Record<string, number>;
			expect(ports.postgres).toBe(base);
			expect(ports.web).toBe(base + 1);
			const fbAnchor = ports.firebase;
			expect(fbAnchor).toBe(base + 2);

			const shared = env.buildEnvVars() as Record<string, string>;
			// Selected emulators in FIREBASE_EMULATORS order: auth, functions, firestore, pubsub
			expect(shared.FIREBASE_AUTH_EMULATOR_HOST).toBe(
				`127.0.0.1:${fbAnchor + 1}`,
			);
			expect(shared.FIREBASE_FUNCTIONS_EMULATOR_HOST).toBe(
				`127.0.0.1:${fbAnchor + 2}`,
			);
			expect(shared.FIRESTORE_EMULATOR_HOST).toBe(`127.0.0.1:${fbAnchor + 3}`);
			expect(shared.PUBSUB_EMULATOR_HOST).toBe(`127.0.0.1:${fbAnchor + 4}`);
			// Next slots: hub (+5), logging (+6), firestoreWebsocket (+7), eventarc (+8), tasks (+9), inspector (+10)
			expect(shared.FIREBASE_EMULATOR_HUB).toBe(`127.0.0.1:${fbAnchor + 5}`);
			expect(shared.CLOUD_EVENTARC_EMULATOR_HOST).toBe(
				`http://127.0.0.1:${fbAnchor + 8}`,
			);
			expect(shared.CLOUD_TASKS_EMULATOR_HOST).toBe(
				`127.0.0.1:${fbAnchor + 9}`,
			);

			const appEnv = env.buildAppEnvVars("firebase") as Record<string, string>;
			expect(appEnv.FIREBASE_FUNCTIONS_INSPECTOR_PORT).toBe(
				String(fbAnchor + 10),
			);

			const generated = env.generatedFiles?.find((f) =>
				f.path.endsWith("firebase.buncargo.json"),
			);
			expect(generated).toBeDefined();
			const renderCtx: GeneratedFileContext = {
				root: slabRoot,
				projectName: env.projectName,
				ports: env.ports,
				urls: env.urls,
				loopbackUrls: env.loopbackUrls,
				publicUrls: env.publicUrls,
				captured: {},
				links: {},
				env: {},
			};
			const rendered = JSON.parse(generated?.render(renderCtx) ?? "{}");
			expect(rendered.emulators.ui.port).toBe(fbAnchor);
			expect(rendered.emulators.auth.port).toBe(fbAnchor + 1);
			expect(rendered.emulators.functions.port).toBe(fbAnchor + 2);
			expect(rendered.emulators.firestore.port).toBe(fbAnchor + 3);
			expect(rendered.emulators.firestore.websocketPort).toBe(fbAnchor + 7);
			expect(rendered.emulators.pubsub.port).toBe(fbAnchor + 4);
			expect(rendered.emulators.hub.port).toBe(fbAnchor + 5);
			expect(rendered.emulators.logging.port).toBe(fbAnchor + 6);
			expect(rendered.emulators.eventarc.port).toBe(fbAnchor + 8);
			expect(rendered.emulators.tasks.port).toBe(fbAnchor + 9);
		});
	});
});
