import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isRecord } from "hanzio";
import { containerRuntimeForEnv, isRuntimeUp } from "../container-runtime";
import {
	checkoutFileErrors,
	checkoutFileProblem,
	checkoutFileSpecs,
	gitignoreRefusals,
	inspectCheckoutFiles,
	lastSyncReport,
} from "../core/checkout-files";
import { childProcessEnv } from "../core/child-env";
import { supportsNodeEnvProxy } from "../core/egress-guard";
import { readEnvOverrides } from "../core/env-overrides";
import {
	appendToGitignore,
	gitignoreCovers,
	isGitIgnored,
} from "../core/gitignore";
import { linkedPortsOf } from "../core/links";
import {
	describeStrayLoopbackUrl,
	findStrayLoopbackUrls,
	isDotenvPath,
	readDotenvFile,
	type StrayLoopbackUrl,
} from "../core/loopback-env";
import {
	describeNodeInstall,
	detectNodeVersion,
	parseNodeRequest,
	readNodePin,
	resolveProjectNode,
	satisfiesNodeRequest,
} from "../core/node-installs";
import { detectPackageManager, readPackageJson } from "../core/package-manager";
import { allocatedExtraPorts } from "../core/port-allocation";
import { canBindPort } from "../core/process";
import {
	missingWatchPaths,
	type WatchPathsOwner,
} from "../core/process/watch-paths";
import { isInteractive } from "../core/prompt";
import { isCI } from "../core/runtime-flags";
import {
	InfisicalLoginError,
	infisicalLoginCommand,
} from "../core/secrets/errors";
import { describeSecretsError, fetchScopeSecrets } from "../core/secrets/index";
import { usesExternalProjectState } from "../core/state-paths";
import {
	prismaSchemaHash,
	readGeneratedPrismaHash,
} from "../prisma/schema-hash";
import type {
	AnyDevEnvironment,
	ProjectNode,
	ResolvedLink,
	SetupCheck,
	TaskConfig,
} from "../types";
import {
	bunInstallCommand,
	pinnedBunVersion,
} from "./commands/check/bun-version";
import { configSecretScopes } from "./secrets-scopes";

/**
 * The checks every checkout gets, before the config's and its integrations'.
 *
 * Only the cheap ones are `fast`: `dev` pays for a fast check on every run in
 * every worktree, and the runtime and Prisma are already handled by `dev`
 * itself (it starts the runtime and runs `prisma.generate`).
 */

/** Whether the root `package.json` declares anything to install. */
function declaresDependencies(root: string): boolean {
	const manifest = readPackageJson(root);
	if (!manifest) return false;
	const { dependencies, devDependencies, workspaces } = manifest;
	return [dependencies, devDependencies, workspaces].some(
		(declared) =>
			(isRecord(declared) || Array.isArray(declared)) &&
			Object.keys(declared).length > 0,
	);
}

/** `node_modules` here or above: module resolution walks up, so a nested project may use its parent's. */
function hasNodeModules(root: string): boolean {
	for (let dir = root; ; dir = dirname(dir)) {
		if (existsSync(join(dir, "node_modules"))) return true;
		if (dirname(dir) === dir) return false;
	}
}

/** The config's checkout files, or none when their declaration is invalid (`doctor` reports that). */
function declaredCheckoutFiles(env: AnyDevEnvironment) {
	return checkoutFileErrors(env.checkoutFiles).length > 0
		? []
		: checkoutFileSpecs(env.checkoutFiles);
}

/**
 * Loopback URLs in this checkout's overrides, dotenv checkout files and
 * computed environment that point outside its port block: at a port nothing
 * serves, or at another checkout's.
 */
export function strayLoopbackUrls(
	env: AnyDevEnvironment,
	links: Readonly<Record<string, ResolvedLink | undefined>> = env.links,
): StrayLoopbackUrl[] {
	const dotenvFiles = declaredCheckoutFiles(env).filter((file) =>
		isDotenvPath(file.path),
	);

	return findStrayLoopbackUrls({
		sources: [
			{ source: "buncargo env set", values: readEnvOverrides(env.root) },
			...dotenvFiles.map((file) => ({
				source: file.path,
				values: readDotenvFile(env.root, file.path),
			})),
			{
				source: "the injected environment",
				values: env.buildEnvVars() as Record<string, string>,
			},
		],
		ports: env.ports as Record<string, number>,
		extraPorts: allocatedExtraPorts(
			env.apps,
			env.ports as Record<string, number>,
			env.portMode,
		),
		allowedPorts: linkedPortsOf(links),
		isListening: (port) => !canBindPort(port),
	});
}

interface SecretsFailure {
	/** `project/environment/path`. */
	scope: string;
	/** The scope's folder (`/backend`), which a cause may name. */
	path?: string;
	cause: string;
}

/** A cause with its own folder taken out, so one refusal of four folders is one cause. */
function causeKey({ cause, path }: SecretsFailure): string {
	return path ? cause.replaceAll(`path "${path}"`, "each path below") : cause;
}

/**
 * The Infisical check's detail: each distinct cause once, then the scopes it
 * refused, so one login refused for several folders prints its refusal once.
 */
export function describeSecretsFailures(
	failures: readonly SecretsFailure[],
): string {
	const byCause = new Map<string, SecretsFailure[]>();
	for (const failure of failures) {
		const key = causeKey(failure);
		byCause.set(key, [...(byCause.get(key) ?? []), failure]);
	}

	const groups = [...byCause];
	const [first] = groups;
	const only = first?.[1][0];
	if (groups.length === 1 && first?.[1].length === 1 && only) {
		return `${only.scope}: ${only.cause}`;
	}
	return groups
		.flatMap(([key, group]) => [
			// One scope keeps the folder its cause names.
			group.length === 1 ? (group[0]?.cause ?? key) : key,
			`  for ${group.map((failure) => failure.scope).join(", ")}`,
		])
		.join("\n");
}

/** App subdirectories that manage their own `package.json` in a rootless repo. */
function independentAppDirs(env: AnyDevEnvironment): string[] {
	const seen = new Set<string>();
	const dirs: string[] = [];
	for (const app of Object.values(env.apps)) {
		if (!app.cwd) continue;
		const abs = resolve(env.root, app.cwd);
		if (abs === env.root || seen.has(abs)) continue;
		seen.add(abs);
		if (declaresDependencies(abs)) dirs.push(app.cwd);
	}
	return dirs;
}

/**
 * `node: "project"`: the Node the checkout runs on, or why it runs on PATH's.
 * Not on `dev`'s fast path: the start says the same itself.
 */
function projectNodeCheck(projectNode: ProjectNode): SetupCheck {
	if (projectNode.install) {
		return {
			name: `Runs on ${describeNodeInstall(projectNode)}`,
			fast: false,
			check: () => true,
		};
	}
	const { pin, problem } = projectNode;
	const asked = pin ? `Node ${pin.spec} (${pin.source})` : "The project's Node";
	return {
		name: `${asked} is installed`,
		severity: "warning",
		fast: false,
		check: () => ({ ok: false, detail: problem }),
	};
}

/**
 * With `node: "project"` off and PATH's Node not the one asked for: the
 * setting, when an install that matches is there already.
 */
function projectNodeHint(root: string): string {
	const resolved = resolveProjectNode(root, process.env, process.platform);
	if (!resolved.install) return "";
	const chosen = describeNodeInstall(resolved);
	return `; ${chosen} is installed: set \`node: "project"\` in dev.config.ts to run the checkout on it`;
}

function coreChecks(
	env: AnyDevEnvironment,
	options: CoreCheckOptions = {},
): SetupCheck[] {
	const checks: SetupCheck[] = [];
	const pinned = pinnedBunVersion(env.root);
	const nodePin = readNodePin(env.root);
	const nodeRequest = nodePin && parseNodeRequest(nodePin.spec);
	const pathNodeVersion = () => detectNodeVersion(childProcessEnv());

	// A fresh worktree has none, and every app then fails on its first import
	// (`tsgo: command not found`) after the containers were already started.
	// ponytail: presence only; a lockfile edit since the install is not caught.
	if (declaresDependencies(env.root)) {
		const manager = detectPackageManager(env.root);
		checks.push({
			name: "Dependencies are installed",
			check: ({ root }) =>
				hasNodeModules(root) || { ok: false, detail: "no node_modules" },
			fix: manager.installCommand,
		});
	} else {
		// Rootless multi-package repos (no root `package.json`) install per app dir.
		const appDirs = independentAppDirs(env);
		if (appDirs.length > 0) {
			const missingDirs = (root: string) =>
				appDirs.filter((cwd) => !hasNodeModules(resolve(root, cwd)));
			const fixCommands = appDirs
				.map(
					(cwd) =>
						`(cd ${cwd} && ${detectPackageManager(resolve(env.root, cwd)).installCommand})`,
				)
				.join(" && ");
			checks.push({
				name: "App dependencies are installed",
				check: ({ root }) => {
					const missing = missingDirs(root);
					return (
						missing.length === 0 || {
							ok: false,
							detail: `no node_modules in ${missing.join(", ")}`,
						}
					);
				},
				fix: async ({ root, env: checkEnv }) => {
					for (const cwd of missingDirs(root)) {
						const manager = detectPackageManager(resolve(root, cwd));
						await checkEnv.exec(manager.installCommand, {
							cwd,
							verbose: true,
							secrets: false,
						});
					}
				},
				fixDescription: `run \`${fixCommands}\``,
			});
		}
	}

	if (pinned) {
		checks.push({
			name: `Bun ${pinned} (.bun-version)`,
			severity: "warning",
			check: () =>
				Bun.version === pinned || {
					ok: false,
					detail: `running ${Bun.version}`,
				},
			fix: bunInstallCommand(pinned),
		});
	}

	const projectNode = env.projectNode;
	if (projectNode) {
		checks.push(projectNodeCheck(projectNode));
	} else if (nodePin && nodeRequest) {
		checks.push({
			name: `Node ${nodePin.spec} (${nodePin.source})`,
			severity: "warning",
			fast: false,
			check: async ({ root }) => {
				const actual = await pathNodeVersion();
				if (!actual) {
					return {
						ok: false,
						detail: `node not found on PATH (expected ${nodePin.spec})`,
					};
				}
				if (satisfiesNodeRequest(actual, nodeRequest)) return true;
				return {
					ok: false,
					detail: `running ${actual}${projectNodeHint(root)}`,
				};
			},
		});
	}

	if (options.egressGuardEnabled) {
		// Under `node: "project"` the apps run on the chosen Node, not PATH's.
		const chosenNode = projectNode?.install?.version;
		checks.push({
			name: "Node supports NODE_USE_ENV_PROXY (egressGuard)",
			severity: "warning",
			fast: chosenNode !== undefined,
			check: async () => {
				const actual = chosenNode ?? (await pathNodeVersion());
				if (!actual) return true;
				return (
					supportsNodeEnvProxy(actual) || {
						ok: false,
						detail: `Node ${actual} ignores NODE_USE_ENV_PROXY; upgrade to Node >= 22.21 or >= 24.5 so Node apps honor egressGuard`,
					}
				);
			},
		});
	}

	const watchOwners = watchPathsOwners(env, options.tasks);
	if (watchOwners.length > 0) {
		checks.push({
			name: "watch.paths exist",
			severity: "warning",
			check: ({ root }) => {
				const missing = missingWatchPaths(root, watchOwners);
				return (
					missing.length === 0 || {
						ok: false,
						detail: `${missing.join("; ")}. Changes there are never seen.`,
					}
				);
			},
		});
	}

	if (!usesExternalProjectState(env.root)) {
		checks.push({
			name: ".buncargo/ is gitignored",
			severity: "warning",
			check: ({ root }) => gitignoreCovers(root, ".buncargo"),
			fix: ({ root }) => appendToGitignore(root, [".buncargo/"]),
			fixDescription: "add `.buncargo/` to .gitignore",
		});
	}

	if (Object.keys(env.services).length > 0) {
		checks.push({
			name: "Container runtime is running",
			fast: false,
			check: () =>
				options.runtimeUp?.() ?? isRuntimeUp(containerRuntimeForEnv(env)),
			fix: () => containerRuntimeForEnv(env).ensureRunning(),
			fixDescription: "start the container runtime",
		});
	}

	const scopes = configSecretScopes({
		root: env.root,
		secrets: env.secrets,
		apps: env.apps,
		tasks: options.tasks,
		integrations: env.integrations,
	}).map(({ scope }) => scope);
	const [firstScope] = scopes;
	if (firstScope) {
		const { siteUrl } = firstScope;
		const login = infisicalLoginCommand(siteUrl);
		checks.push({
			name: "Infisical secrets are readable",
			fast: false,
			check: async () => {
				// All scopes at once: each is an `infisical export` of its own.
				const outcomes = await Promise.all(
					scopes.map(async (scope): Promise<SecretsFailure | undefined> => {
						try {
							await fetchScopeSecrets(scope);
							return undefined;
						} catch (error) {
							const path = scope.path === "/" ? "" : scope.path;
							return {
								scope: `${scope.projectId}/${scope.environment}${path}`,
								path: scope.path,
								cause: describeSecretsError(error),
							};
						}
					}),
				);
				const failures = outcomes.filter(
					(outcome): outcome is SecretsFailure => outcome !== undefined,
				);
				return (
					failures.length === 0 || {
						ok: false,
						detail: describeSecretsFailures(failures),
					}
				);
			},
			fix: async (ctx) => {
				if (!isInteractive() || isCI()) {
					throw new InfisicalLoginError(
						`The Infisical session for ${siteUrl} is missing or expired and cannot run an interactive login in a headless/CI shell.`,
						siteUrl,
					);
				}
				// `secrets: false` keeps `exec` from prefetching the expired scope before logging in.
				const result = await ctx.env.exec(login, {
					verbose: true,
					throwOnError: false,
					secrets: false,
				});
				if (result.exitCode !== 0) {
					throw new Error(`exited with code ${result.exitCode}`);
				}
			},
			fixDescription: `run \`${login}\``,
		});
	}

	const checkoutFiles = declaredCheckoutFiles(env);
	if (checkoutFiles.length > 0) {
		const paths = checkoutFiles.map((file) => file.path);

		// Fast because loading already synced them: `dev` reads that report
		// rather than forking git again. `doctor` loads without syncing and
		// inspects here.
		checks.push({
			name: "Checkout files are current",
			severity: "warning",
			check: ({ root }) => {
				const report =
					lastSyncReport(root) ?? inspectCheckoutFiles(root, checkoutFiles);
				const problems = report.files.flatMap((file) => {
					const problem = checkoutFileProblem(file);
					return problem ? [`${file.path} ${problem}`] : [];
				});
				return (
					problems.length === 0 || { ok: false, detail: problems.join("; ") }
				);
			},
		});

		checks.push({
			name: "Checkout files are gitignored",
			severity: "warning",
			fast: false,
			check: ({ root }) => {
				const refused = [...gitignoreRefusals(root, paths)].map(
					([path, reason]) => `${path} ${reason}`,
				);
				return (
					refused.length === 0 || { ok: false, detail: refused.join("; ") }
				);
			},
			// Tracked files stay tracked; the detail says how to untrack them.
			fix: ({ root }) =>
				appendToGitignore(
					root,
					[...gitignoreRefusals(root, paths)]
						.filter(([, reason]) => reason === "is not gitignored")
						.map(([path]) => `/${path}`),
				),
			fixDescription: "add them to .gitignore",
		});
	}

	// Fast: a few files and one bind probe per stray port. Without it the run
	// meets a refused connection minutes later. Skipped until the checkout has
	// allocated its ports: an unprobed preview block would make every URL a
	// shared file carries read as stray. One line per variable.
	checks.push({
		name: "Loopback URLs point at this checkout",
		severity: "warning",
		check: () => {
			// A preview (hashed, shifted past a claim, or unallocated) is no
			// block of this checkout's yet; its claim or BUNCARGO_PORT_OFFSET is.
			const ownsBlock =
				env.portOffsetProvenance === "claim" ||
				env.portOffsetProvenance === "env";
			if (!ownsBlock) return true;

			const stray = strayLoopbackUrls(env);
			return (
				stray.length === 0 || {
					ok: false,
					detail: stray.map(describeStrayLoopbackUrl).join("\n"),
				}
			);
		},
	});

	const ignored = (env.generatedFiles ?? []).filter(
		(file) => file.gitignore && !isAbsolute(file.path),
	);
	if (ignored.length > 0) {
		checks.push({
			name: "Generated files are gitignored",
			severity: "warning",
			// `git check-ignore` rather than reading .gitignore: patterns, nested
			// ignore files and negations all count, and only git knows them.
			fast: false,
			check: ({ root }) => {
				const tracked = ignored
					.map((file) => file.path)
					.filter((path) => !isGitIgnored(root, path));
				return (
					tracked.length === 0 || {
						ok: false,
						detail: `not ignored: ${tracked.join(", ")}`,
					}
				);
			},
			fix: ({ root }) =>
				appendToGitignore(
					root,
					ignored
						.map((file) => file.path)
						.filter((path) => !isGitIgnored(root, path)),
				),
			fixDescription: "add them to .gitignore",
		});
	}

	const prisma = env.prisma;
	if (prisma?.generateCommand) {
		const dir = join(env.root, prisma.cwd);
		checks.push({
			name: "Prisma client is generated",
			fast: false,
			check: ({ root }) => {
				const current = prismaSchemaHash(dir);
				const generated = readGeneratedPrismaHash(root);
				if (!current || current === generated) return true;
				return {
					ok: false,
					detail: generated
						? "the schema changed since the last generate"
						: "not generated by buncargo yet",
				};
			},
			fix: async () => {
				const code = await prisma.generate();
				if (code !== 0) {
					throw new Error(`prisma generate exited with ${code}`);
				}
			},
			fixDescription: `run \`${prisma.generateCommand}\``,
		});
	}

	return checks;
}

/**
 * The apps' and tasks' `watch.paths`, each with the directory it is relative
 * to: an app's `cwd`; a task's own `cwd`, else its app's.
 */
function watchPathsOwners(
	env: AnyDevEnvironment,
	configured: CoreCheckOptions["tasks"],
): WatchPathsOwner[] {
	const apps: WatchPathsOwner[] = Object.entries(env.apps).flatMap(
		([name, app]) =>
			app.watch
				? [
						{
							field: `apps.${name}.watch.paths`,
							paths: app.watch.paths,
							cwd: app.cwd,
							base: "the app's cwd",
						},
					]
				: [],
	);
	const tasks: WatchPathsOwner[] = Object.entries(configured ?? {}).flatMap(
		([name, task]) => {
			if (!task.watch) return [];
			const appCwd = task.app ? env.apps[task.app]?.cwd : undefined;
			return [
				{
					field: `tasks.${name}.watch.paths`,
					paths: task.watch.paths,
					cwd: task.cwd ?? appCwd,
					base:
						task.cwd === undefined && task.app
							? `app ${task.app}'s cwd`
							: "the task's cwd",
				},
			];
		},
	);
	return [...apps, ...tasks];
}

interface CoreCheckOptions {
	egressGuardEnabled?: boolean;
	/** The config's `tasks`, for their `watch.paths` and `secrets`. */
	tasks?: Readonly<
		Record<string, Pick<TaskConfig, "app" | "cwd" | "watch" | "secrets">>
	>;
	/**
	 * Whether the env's container runtime is up, when the caller already
	 * asked it (`doctor` probes once per run): otherwise the check probes.
	 */
	runtimeUp?: () => boolean;
}

/** Core checks, then the config's `setupChecks` (its integrations' already appended there). */
export function allChecks(
	env: AnyDevEnvironment,
	configured: readonly SetupCheck[] | undefined,
	options: CoreCheckOptions = {},
): SetupCheck[] {
	return [...coreChecks(env, options), ...(configured ?? [])];
}
