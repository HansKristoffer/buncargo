import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { isRecord } from "hanzio";
import { childProcessEnv } from "../core/child-env";
import { guardsApp } from "../core/egress-guard/rules";
import { appendToGitignore, isGitIgnored } from "../core/gitignore";
import {
	detectNodeVersion,
	listNodeInstalls,
	type NodeLookupEnv,
	nodeInstallCommand,
	pickNodeInstall,
} from "../core/node-installs";
import {
	detectPackageManager,
	findLockfile,
	readPackageJson,
} from "../core/package-manager";
import { execAsync } from "../core/process/exec";
import {
	missingWatchPaths,
	type WatchPathsOwner,
} from "../core/process/watch-paths";
import { sharedRead } from "../core/read-scope";
import { shellQuote } from "../core/shell-quote";
import { lookupOnPath } from "../core/tool-binary";
import { parseVersion } from "../core/version";
import type { CheckOutcome, SetupCheck } from "../types";
import { firebaseCli, firebaseCliAt } from "./cli";
import {
	type FirebaseEmulator,
	missingEmulatorDownloads,
	uiEnabled,
} from "./emulators";
import { resolveFunctionsSourceDir } from "./functions-env";
import { type FirebaseProject, functionsCodebases } from "./project";

/** The emulators `firebase-tools` runs on the JVM. */
const JAVA_EMULATORS: readonly FirebaseEmulator[] = [
	"firestore",
	"database",
	"storage",
	"pubsub",
];

/**
 * Where `firebase-tools` keeps the emulators' jars and zips, as it decides:
 * `FIREBASE_EMULATORS_PATH`, else `~/.cache/firebase/emulators`.
 */
function emulatorCacheEntries(env: NodeJS.ProcessEnv): string[] {
	const dir =
		env.FIREBASE_EMULATORS_PATH ||
		join(homedir(), ".cache", "firebase", "emulators");
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

/**
 * The Node major the Cloud Functions ask for: `functions.runtime` in the
 * Firebase config (`"nodejs22"`), else `engines.node` in the functions'
 * `package.json` (`"22"`, `">=22"`), else `undefined`.
 */
export function requestedFunctionsNode(
	rawFirebaseConfig: Readonly<Record<string, unknown>>,
	functionsPackageJson: unknown,
): { major: number; from: string } | undefined {
	const runtime = functionsCodebases(rawFirebaseConfig).at(0)?.runtime;
	const fromRuntime =
		typeof runtime === "string"
			? /^nodejs(\d+)$/.exec(runtime)?.[1]
			: undefined;
	if (fromRuntime) {
		return {
			major: Number(fromRuntime),
			from: `functions.runtime "${runtime}"`,
		};
	}

	const engines = isRecord(functionsPackageJson)
		? functionsPackageJson.engines
		: undefined;
	const node = isRecord(engines) ? engines.node : undefined;
	const fromEngines =
		typeof node === "string" ? /^\D*(\d+)/.exec(node)?.[1] : undefined;
	return fromEngines
		? { major: Number(fromEngines), from: `engines.node "${node}"` }
		: undefined;
}

/** Bounds `java -version` so a broken stub (such as macOS's prompt shim) never hangs. */
const JAVA_VERSION_TIMEOUT_MS = 5_000;

/**
 * Parse the major Java version from `java -version` output (or a JDK `release`
 * file's `JAVA_VERSION="..."` line).
 *
 * Handles both legacy `1.8.0_412` → `8` and modern `17.0.12` / `21` / `22-ea`
 * → `17` / `21` / `22`.
 */
export function parseJavaMajorVersion(output: string): number | undefined {
	const quoted = /(?:version\s+|JAVA_VERSION=)"(\d+)(?:\.(\d+))?/i.exec(output);
	const match =
		quoted ?? /\b(?:java|openjdk)\s+(\d+)(?:\.(\d+))?/i.exec(output);
	if (!match) return undefined;

	const first = Number.parseInt(match[1], 10);
	if (first === 1) {
		return match[2] === undefined ? undefined : Number.parseInt(match[2], 10);
	}

	return first;
}

function majorVersionOf(version: string | undefined): number | undefined {
	const parsed = version ? parseVersion(version) : undefined;
	if (!parsed) return undefined;
	return Number.parseInt(parsed.split(".")[0], 10);
}

/**
 * Decide whether the detected Java major version satisfies the installed
 * `firebase-tools` version.
 *
 * Java `< 11` always fails (Firestore/Storage emulators fail on Java 8).
 * Java `>= 21` always passes. Java `11..20` warns on `firebase-tools` 13 (or
 * when the CLI version is unknown) and fails on `firebase-tools` 14+.
 */
export function evaluateJavaVersion(
	javaMajor: number | undefined,
	firebaseVersion: string | undefined,
): CheckOutcome {
	if (javaMajor === undefined) {
		return {
			ok: false,
			detail:
				"Could not determine Java version from `java -version`. Install JDK 21 or newer and put its bin directory on PATH.",
		};
	}

	if (javaMajor < 11) {
		return {
			ok: false,
			detail: `Java ${javaMajor} is installed, which is too old for the Firestore, Realtime Database and Storage emulators (require JDK 11+, and JDK 21+ on firebase-tools 14+). Install JDK 21 or newer and put its bin directory on PATH.`,
		};
	}

	if (javaMajor >= 21) return true;

	const cliMajor = majorVersionOf(firebaseVersion);
	if (cliMajor !== undefined && cliMajor >= 14) {
		return {
			ok: false,
			detail: `Java ${javaMajor} is installed, but firebase-tools ${firebaseVersion} requires JDK 21 or newer for the Firestore, Realtime Database and Storage emulators. Install JDK 21+ and put its bin directory on PATH.`,
		};
	}

	if (cliMajor === 13) {
		return {
			ok: false,
			severity: "warning",
			detail: `Java ${javaMajor} is installed; firebase-tools ${firebaseVersion} supports JDK 11+, but upgrading to JDK 21+ is required for firebase-tools 14+.`,
		};
	}

	return {
		ok: false,
		severity: "warning",
		detail: `Java ${javaMajor} is installed; firebase-tools 14+ requires JDK 21 or newer for the Firestore, Realtime Database and Storage emulators. Upgrade to JDK 21+ and put its bin directory on PATH.`,
	};
}

/**
 * Read `JAVA_VERSION="..."` from the JDK's `release` file beside `javaBin`
 * without spawning a JVM. Returns `undefined` for shims or JDKs without one.
 */
function readJdkReleaseMajor(javaBin: string): number | undefined {
	try {
		const releasePath = join(
			dirname(dirname(realpathSync(javaBin))),
			"release",
		);
		if (!existsSync(releasePath)) return undefined;
		return parseJavaMajorVersion(readFileSync(releasePath, "utf8"));
	} catch {
		// Unresolvable symlink or unreadable release file; fall through to `java -version`.
		return undefined;
	}
}

/** Determine the Java major version, preferring the JDK `release` file over spawning `java -version`. */
async function detectJavaMajorVersion(
	javaBin: string,
): Promise<number | undefined> {
	const fromRelease = readJdkReleaseMajor(javaBin);
	if (fromRelease !== undefined) return fromRelease;

	const result = await execAsync(
		[javaBin, "-version"],
		process.cwd(),
		{},
		{ timeoutMs: JAVA_VERSION_TIMEOUT_MS, throwOnError: false },
	).catch(() => undefined);
	if (result?.exitCode !== 0) return undefined;
	return parseJavaMajorVersion(`${result.stdout}\n${result.stderr}`);
}

/**
 * Read `firebase-tools`'s installed version from `package.json` without
 * spawning the Node CLI on the fast startup path.
 */
function readFirebaseToolsVersion({
	dirs,
	bin,
}: ReturnType<typeof firebaseCliAt>): string | undefined {
	for (const dir of dirs) {
		const version = readFirebaseToolsPackageVersion(
			join(dir, "node_modules", "firebase-tools"),
		);
		if (version) return version;
	}

	if (existsSync(bin)) {
		try {
			let dir = dirname(realpathSync(bin));
			for (let depth = 0; depth < 6; depth += 1) {
				const version = readFirebaseToolsPackageVersion(dir);
				if (version) return version;
				const parent = dirname(dir);
				if (parent === dir) break;
				dir = parent;
			}
		} catch {
			// Unresolvable symlink: fall back to undefined without spawning Node.
		}
	}

	return undefined;
}

/** The version in `dir/package.json` when that package is `firebase-tools`. */
function readFirebaseToolsPackageVersion(dir: string): string | undefined {
	const pkg = readPackageJson(dir);
	return pkg?.name === "firebase-tools" && typeof pkg.version === "string"
		? parseVersion(pkg.version)
		: undefined;
}

/**
 * What runs the functions on Node `major`: `.nvmrc` under `node: "project"`;
 * else that setting when an install is there, else the command that adds one.
 */
export function functionsNodeFix(
	major: number,
	/** `"chosen"`: `node: "project"` found an install; `"unmatched"`: it is on and found none. */
	projectNode: "off" | "chosen" | "unmatched",
	env: NodeLookupEnv,
	platform: NodeJS.Platform,
): string {
	if (projectNode === "chosen") {
		return `Pin Node ${major} in .nvmrc, which \`node: "project"\` runs the checkout on`;
	}
	const request = { kind: "version", parts: [major] } as const;
	const { installs, managers } = listNodeInstalls(env, platform);
	const install = pickNodeInstall(installs, request, (binDir) =>
		existsSync(join(binDir, "node")),
	);
	if (install && projectNode === "off") {
		return `Node ${install.version} is installed under ${install.manager}: set \`node: "project"\` in dev.config.ts with ${major} in .nvmrc`;
	}
	if (install && projectNode === "unmatched") {
		return `Node ${install.version} is installed under ${install.manager}: pin ${major} in .nvmrc, which \`node: "project"\` runs the checkout on`;
	}
	const manager = managers[0] ?? "nvm";
	const setting =
		projectNode === "off"
			? ', then set `node: "project"` in dev.config.ts'
			: "";
	return `Install it (\`${nodeInstallCommand(manager, request)}\`) and pin ${major} in .nvmrc${setting}`;
}

export function firebaseChecks(state: {
	project: (root: string) => FirebaseProject;
	workdir: (root: string) => string;
	cliDir?: string;
	emulators: (root: string) => readonly FirebaseEmulator[];
	/** The data directory, relative to the root; undefined without persistence. */
	dataDir: (root: string) => string | undefined;
	/** Optional `functionsEnv` `.env` path relative to the root, checked for `.gitignore`. */
	functionsEnvPath?: (root: string) => string | undefined;
	/** The Firebase config file name relative to workdir. */
	configFile: string;
	/** Checkout root (when known at config time) for package-manager-aware install hints. */
	root?: string;
	/** App key for checking whether an active profile excluded Firebase. */
	appName: string;
	/** `functionsBuild.watch.paths` and the `cwd` they are relative to. */
	functionsBuildWatch?: WatchPathsOwner;
}): SetupCheck[] {
	const { configFile, cliDir } = state;
	const cli = (root: string) =>
		firebaseCliAt(root, state.workdir(root), cliDir);
	// Where the CLI is installed, and the package manager that finds its binary there.
	const resolveCliManager = (root: string) => {
		const workdir = state.workdir(root);
		const workdirLock = findLockfile(workdir);
		if (workdirLock) return { dir: workdir, manager: workdirLock.manager };
		return { dir: root, manager: detectPackageManager(root) };
	};
	const installFix = () =>
		state.root
			? resolveCliManager(state.root).manager.addDevCommand("firebase-tools")
			: "bun add -d firebase-tools";
	const missingDownloads = (root: string) =>
		missingEmulatorDownloads(
			state.emulators(root),
			uiEnabled(state.project(root).raw),
			emulatorCacheEntries(process.env),
		);
	const downloadCommand = (root: string, name: string) => {
		const args = [`setup:emulators:${name}`];
		if (cliDir !== undefined) {
			const { bin } = cli(root);
			return {
				dir: root,
				argv: [bin, ...args],
				display: [shellQuote(bin), ...args].join(" "),
			};
		}
		const { dir, manager } = resolveCliManager(root);
		return {
			dir,
			argv: manager.execArgs("firebase", args),
			display: manager.execDisplay("firebase", args),
		};
	};
	const whenActive =
		(fn: SetupCheck["check"]): SetupCheck["check"] =>
		(ctx) => {
			if (ctx.activeApps !== undefined && !ctx.activeApps.has(state.appName)) {
				return true;
			}
			return fn(ctx);
		};

	const buildWatch = state.functionsBuildWatch;
	const checks: SetupCheck[] = [
		...(buildWatch
			? [
					{
						name: "functionsBuild watch.paths exist",
						severity: "warning" as const,
						check: whenActive(({ root }) => {
							const missing = missingWatchPaths(root, [buildWatch]);
							return (
								missing.length === 0 || {
									ok: false,
									detail: `${missing.join("; ")}. The functions are not rebuilt when it changes.`,
								}
							);
						}),
					},
				]
			: []),
		{
			name: "Firebase CLI is installed",
			check: whenActive(({ root }) => {
				if (cliDir === undefined) {
					return firebaseCli.installed([state.workdir(root), root]);
				}
				const { bin } = cli(root);
				return (
					Bun.which(bin) !== null || {
						ok: false,
						detail: `Missing Firebase CLI at ${bin}. Install firebase-tools in ${cliDir} or remove cliDir.`,
					}
				);
			}),
			...(cliDir === undefined ? { fix: installFix() } : {}),
		},
		{
			name: `${configFile} exists`,
			check: whenActive(({ root }) => {
				const project = state.project(root);
				if (project.error) {
					return {
						ok: false,
						detail: `${relative(root, project.path)}: ${project.error}`,
					};
				}

				if (!project.exists) {
					return {
						ok: false,
						detail: `No ${relative(root, project.path)}; run \`firebase init emulators\``,
					};
				}

				return (
					state.emulators(root).length > 0 || {
						ok: false,
						detail: `${relative(root, project.path)} configures no emulator; run \`firebase init emulators\``,
					}
				);
			}),
		},
		{
			name: "Java is installed for the Firebase emulators",
			check: whenActive(async ({ root }) => {
				const needsJava = state
					.emulators(root)
					.some((name) => JAVA_EMULATORS.includes(name));
				if (!needsJava) return true;

				const env = childProcessEnv();
				const javaBin = lookupOnPath("java", env);
				if (!javaBin) {
					return {
						ok: false,
						detail:
							"Firestore, Realtime Database, Pub/Sub and Storage emulators need a JDK 21 or newer on PATH",
					};
				}

				// Once per doctor run: every profile that changes Firebase asks again.
				const javaMajor = await sharedRead(`java-major:${javaBin}`, () =>
					detectJavaMajorVersion(javaBin),
				);
				if (javaMajor !== undefined && (javaMajor < 11 || javaMajor >= 21)) {
					return evaluateJavaVersion(javaMajor, undefined);
				}

				const cliVersion =
					javaMajor === undefined
						? undefined
						: readFirebaseToolsVersion(cli(root));
				return evaluateJavaVersion(javaMajor, cliVersion);
			}),
		},
		{
			name: "Firebase emulator downloads are cached",
			check: whenActive(({ root, egressGuard }) => {
				const missing = missingDownloads(root);
				if (missing.length === 0) return true;

				const commands = missing
					.map((download) => downloadCommand(root, download.name).display)
					.join(" && ");
				const guarded =
					egressGuard?.enabled &&
					egressGuard.mode === "block" &&
					guardsApp(egressGuard, state.appName);
				const why = guarded
					? "the egress guard would refuse the CLI's first download"
					: "the first start downloads them";
				return {
					ok: false,
					...(guarded ? {} : { severity: "warning" as const }),
					detail: `${missing.map((download) => download.name).join(", ")} not downloaded yet (${why}); run \`${commands}\``,
				};
			}),
			fix: ({ root }) => {
				for (const download of missingDownloads(root)) {
					const { dir, argv, display } = downloadCommand(root, download.name);
					const result = Bun.spawnSync(argv, {
						cwd: dir,
						stdin: "ignore",
						stdout: "inherit",
						stderr: "inherit",
						env: childProcessEnv(),
					});
					if (result.exitCode !== 0) {
						const message = `\`${display}\` failed in ${dir} (exit ${result.exitCode}); its output is above.`;
						throw new Error(message);
					}
				}
			},
			fixDescription:
				cliDir === undefined
					? "run `firebase setup:emulators:<name>` for each missing download, through the project's package manager"
					: "run the configured Firebase CLI to fetch each missing emulator",
		},
		{
			name: "Firebase emulator data is gitignored",
			severity: "warning",
			fast: false,
			check: whenActive(({ root }) => {
				const dir = state.dataDir(root);
				if (!dir) return true;

				return (
					isGitIgnored(root, dir, { directory: true }) || {
						ok: false,
						detail: `${dir} is not gitignored`,
					}
				);
			}),
			fix: ({ root }) => {
				const dir = state.dataDir(root);
				if (dir) appendToGitignore(root, [`/${dir}`]);
			},
			fixDescription: "add it to .gitignore",
		},
		{
			name: "Firebase CLI version is tested",
			fast: false,
			severity: "warning",
			check: whenActive(async ({ root }) => {
				const selected = cli(root);
				// Prefer package.json metadata over spawning the Node CLI (~200ms).
				const version =
					readFirebaseToolsVersion(selected) ??
					(await sharedRead(`firebase:version:${root}:${selected.bin}`, () =>
						firebaseCli.versionAsync(selected.bin, root),
					));
				if (!version) {
					return { ok: false, detail: "`firebase --version` failed" };
				}

				return (
					firebaseCli.isTested(version) || {
						ok: false,
						detail: `Firebase CLI ${version} is outside the tested 13.x–15.x range`,
					}
				);
			}),
		},
	];

	checks.push({
		name: "Cloud Functions run on the Node they ask for",
		severity: "warning",
		fast: false,
		check: whenActive(async ({ root, env }) => {
			if (!state.emulators(root).includes("functions")) return true;

			const project = state.project(root);
			const source = join(
				dirname(project.path),
				resolveFunctionsSourceDir(project.raw),
			);
			const requested = requestedFunctionsNode(
				project.raw,
				readPackageJson(source),
			);
			if (!requested) return true;

			// `node: "project"` runs the CLI, and with it the functions, on the
			// chosen Node; without a match, on PATH's.
			const chosen = env.projectNode?.install;
			const runsOn = chosen
				? { major: majorVersionOf(chosen.version), from: chosen.manager }
				: {
						major: majorVersionOf(await detectNodeVersion(childProcessEnv())),
						from: "PATH",
					};
			if (runsOn.major === undefined) return true;
			// A detail on a pass tells it from the vacuous one above, which
			// `doctor` needs to say the check a profile makes relevant.
			if (runsOn.major === requested.major) {
				return { ok: true, detail: `Node ${runsOn.major} (${runsOn.from})` };
			}
			return {
				ok: false,
				detail: `The functions ask for Node ${requested.major} (${requested.from}), and the Functions emulator runs them on the Node that runs the Firebase CLI: Node ${runsOn.major}, from ${runsOn.from}. ${functionsNodeFix(requested.major, chosen ? "chosen" : env.projectNode ? "unmatched" : "off", process.env, process.platform)}`,
			};
		}),
	});

	if (state.functionsEnvPath) {
		const resolvePath = state.functionsEnvPath;
		checks.push({
			name: "Firebase functions .env is gitignored",
			severity: "warning",
			fast: false,
			check: whenActive(({ root }) => {
				const rel = resolvePath(root);
				if (!rel) return true;
				return (
					isGitIgnored(root, rel) || {
						ok: false,
						detail: `${rel} is not gitignored (firebase functionsEnv writes secrets there)`,
					}
				);
			}),
			fix: ({ root }) => {
				const rel = resolvePath(root);
				if (rel) appendToGitignore(root, [`/${rel}`]);
			},
			fixDescription: "add it to .gitignore",
		});
	}

	return checks;
}
