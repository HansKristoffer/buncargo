import type { AppConfig, AppWatchConfig, SecretsScopeInput } from "./app";
import type { EgressGuardOption, EnvValues, EnvVarsBuilder } from "./config";
import type { AnyDevEnvironment } from "./environment";
import type {
	BuncargoIntegration,
	IntegrationAdds,
	ProfileIntegrationOptions,
} from "./integrations";
import type { LinkConfig, ProfileLinkOverride, ResolvedLink } from "./links";
import type { ResolvedEgressGuardConfig } from "./resolved";
import type { ServiceConfig } from "./service";

/** What a {@link SetupCheck} is handed. */
export interface CheckContext {
	/** Monorepo root; resolve relative paths against this. */
	root: string;
	/** The loaded environment: its apps, ports and `exec` in the checkout env. */
	env: AnyDevEnvironment;
	/** Set when the active profile restricts the run to a subset of apps. */
	activeApps?: ReadonlySet<string>;
	/** The run's egress guard after the active profile, when one is on. */
	egressGuard?: ResolvedEgressGuardConfig;
}

/** `true` passes; `{ ok: false, detail }` fails with a reason. `severity` overrides the check's own for this result. */
export type CheckOutcome =
	boolean | { ok: boolean; detail?: string; severity?: "error" | "warning" };

/**
 * A precondition of the checkout, such as generated code that has to exist.
 * `buncargo dev` runs the fast ones and stops with the fix; `buncargo setup`
 * and `buncargo doctor` run all of them, and `setup` offers each fix.
 */
export interface SetupCheck {
	/** Shown when the check fails, e.g. `'GraphQL types'`. */
	name: string;
	/** Return true when the checkout is ready. A check that throws has failed. */
	check: (ctx: CheckContext) => CheckOutcome | Promise<CheckOutcome>;
	/** A command run from the monorepo root, or a function for fixes that edit files. */
	fix?: string | ((ctx: CheckContext) => void | Promise<void>);
	/** What a function `fix` does, shown before asking to run it. */
	fixDescription?: string;
	/**
	 * Run on every `buncargo dev`. Default: true. Set false for anything that
	 * spawns a process or talks to a network; `setup` and `doctor` still run it.
	 */
	fast?: boolean;
	/** A warning is reported but never stops `dev` or fails `setup`. Default: error. */
	severity?: "error" | "warning";
}

/** What a {@link PreflightStep} is handed. */
interface PreflightContext extends CheckContext {
	/**
	 * Whether a person is at the terminal: the step may prompt, open a browser
	 * or run an interactive login. False in CI, agents and piped output.
	 */
	interactive: boolean;
}

/**
 * A step `buncargo dev` runs with the real terminal before the TUI takes the
 * screen, such as a login. Throwing stops the start with its message.
 */
export interface PreflightStep {
	name: string;
	/** Run only when one of these apps is selected. Default: always. */
	apps?: readonly string[];
	run(ctx: PreflightContext): void | Promise<void>;
}

/**
 * A named one-off script run with `buncargo run <name>`: the checkout env
 * (and `app`'s env and secrets), with `requiredServices` started first.
 */
export interface TaskConfig<
	// Keys rather than the service/app records: `keyof` would make this
	// contravariant in them, and a typed config would stop being an AnyDevConfig.
	TServiceKey extends string = string,
	TAppKey extends string = string,
> {
	/** Shell command. Arguments after `buncargo run <name> --` are appended. */
	command: string;
	/** One line for `buncargo run` and `buncargo help`. */
	description?: string;
	/** Use this app's env, secrets and default working directory. */
	app?: TAppKey;
	/**
	 * Infisical secrets for this task: a scope merged over the config-level one,
	 * or `false` for none. Default: `app`'s, else the config-level `secrets`.
	 */
	secrets?: SecretsScopeInput | false;
	/**
	 * Run behind the config's `egressGuard`. Default: only when `app` is guarded;
	 * `false` runs unguarded even then.
	 */
	egressGuard?: boolean;
	/** Working directory relative to the monorepo root. Default: the app's `cwd`, else the root. */
	cwd?: string;
	/** Started (with their Compose dependencies) when they are not running. */
	requiredServices?: readonly TServiceKey[];
	/**
	 * Run during `buncargo dev` once every named app is healthy, and again when
	 * one restarts. A failure never fails the run.
	 */
	onAppReady?: readonly TAppKey[];
	/**
	 * Run during `buncargo dev` whenever these files change (`--no-watch` turns
	 * it off). Paths are relative to the task's working directory. A failure
	 * never fails the run.
	 */
	watch?: AppWatchConfig;
}

/** What a generated file's `render` sees. */
export interface GeneratedFileContext {
	root: string;
	projectName: string;
	ports: Readonly<Record<string, number>>;
	urls: Readonly<Record<string, string>>;
	loopbackUrls: Readonly<Record<string, string>>;
	/** Tunnel and captured public URLs, by app/service; empty until known. */
	publicUrls: Readonly<Record<string, string | undefined>>;
	/** Values apps printed (`captures`); empty until captured. */
	captured: Readonly<Record<string, string>>;
	/** Live state of linked repos declared under `links`, by alias. */
	links: Readonly<Record<string, ResolvedLink | undefined>>;
	/** The process environment with the checkout's shared env on top. */
	env: Readonly<Record<string, string | undefined>>;
}

/**
 * A file rendered before servers start, and again whenever what it reads changes
 * (a capture, a tunnel URL, a port). Written only when the content changed.
 */
export interface GeneratedFileConfig {
	/** Relative to the monorepo root. */
	path: string;
	/** The whole file. Values not known yet should render a placeholder. */
	render: (ctx: GeneratedFileContext) => string;
	/** Should be gitignored; `doctor` and `setup` check that it is. */
	gitignore?: boolean;
}

/** What `buncargo typecheck` checks beyond the workspaces it discovers. */
export interface TypecheckConfig {
	/**
	 * More directories to check, relative to the root; globs allowed. Each runs
	 * its `typecheck` script, else `tsc --noEmit -p tsconfig.json`. An entry that
	 * matches nothing, or a directory with neither, fails the check.
	 */
	include?: readonly string[];
	/** Workspaces to leave out: paths, globs, or a workspace's basename. */
	exclude?: readonly string[];
	/**
	 * Default `--concurrency` of `buncargo typecheck` and `buncargo check`;
	 * `BUNCARGO_TYPECHECK_CONCURRENCY` outranks it. Unset: sized to the machine.
	 */
	concurrency?: number;
	/** Named selections for `buncargo typecheck --group=<name>`, to split the check across CI runners. */
	groups?: Record<string, TypecheckGroupConfig>;
	/**
	 * The `package.json` scripts that check a workspace, each its own job:
	 * `["typecheck", "typecheck:e2e"]`. Default: `["typecheck"]`.
	 */
	scripts?: readonly string[];
}

/** One `typecheck.groups` entry. */
export interface TypecheckGroupConfig {
	/** Only these workspaces (path or basename), like `--only`. */
	only?: readonly string[];
	/** Leave these out, on top of `typecheck.exclude`. */
	exclude?: readonly string[];
	/** Also check the root dev config. Default: true. */
	rootConfig?: boolean;
}

/** A project check `buncargo check` runs besides its own steps, such as a codegen drift check. */
export interface CheckGateConfig {
	/** Shown in the step line: `✓ <name> 1.2s`. */
	name: string;
	/** Shell command, run from `cwd`. */
	command: string;
	/** Relative to the monorepo root. Default: the root. */
	cwd?: string;
	/**
	 * Globs of changed files that select the gate (`apps/web/**`, `**\/*.md`).
	 * A change to a root manifest, lockfile, tsconfig or the dev config
	 * selects every gate. Unset: always runs. `check --all` runs every gate.
	 */
	when?: readonly string[];
	/** Also run in `check --staged` (the pre-commit hook). Default: true. */
	staged?: boolean;
	/**
	 * Selected by a change to a root manifest, lockfile, tsconfig or the dev
	 * config, as well as by `when`. Default: true.
	 */
	rootWide?: boolean;
	/** Shell command that repairs what the gate reports. `check --fix` runs it from `cwd` when the gate fails, then checks again. */
	fix?: string;
	/**
	 * Skip the gate when it passed on this exact working tree in the last half
	 * hour. Default: true. Set false for a gate whose result depends on more than
	 * git sees: a database, the network, an ignored file.
	 */
	reuse?: boolean;
}

/** Tests that guard files they do not sit next to, such as an integration test over a whole folder. */
export interface CheckTestAlsoConfig {
	/** Globs of changed files that select the tests. */
	when: readonly string[];
	/** The test files to run: paths or globs relative to the root. */
	tests: readonly string[];
}

/** Tests `check` selects but lists instead of running, because they need services. */
export interface CheckTestDeferredConfig {
	/** Globs of the test files to leave out (`**\/*.database.test.ts`). */
	files: readonly string[];
	/**
	 * The command the files are passed to, shown for running them by hand or
	 * in CI (`bunx buncargo ci -- bun test`). Default: `check.testCommand`.
	 */
	command?: string;
	/** Fail the check when it leaves a test out. Default: false. */
	strict?: boolean;
}

/** `buncargo check`: one command for the change in front of you. */
export interface CheckConfig {
	/** Project checks, in order, after the typecheck. */
	gates?: readonly CheckGateConfig[];
	/**
	 * The test runner the tests next to changed files are passed to.
	 * Default: `bun test`.
	 */
	testCommand?: string;
	/** Globs of test files never run by `check` (e2e suites). */
	testExclude?: readonly string[];
	/** Tests a change selects beyond the ones next to the changed files. */
	testAlso?: readonly CheckTestAlsoConfig[];
	/** Selected tests that need services: listed, not run. */
	testDeferred?: CheckTestDeferredConfig;
	/**
	 * Format with `bun fmt` before Biome: every file it knows, or only these
	 * globs. `.prettierignore` still applies. Needs Bun 1.4.4. Default: off.
	 */
	format?: boolean | readonly string[];
	/**
	 * Check relative Markdown links and documented commands. Default: true.
	 * `{ paths: true }` also checks backticked repository paths.
	 */
	docs?: boolean | DocsCheckConfig;
}

/** `check.docs` as an object: the docs check with its opt-in parts. */
export interface DocsCheckConfig {
	/** Report a backticked path (`apps/api/src/index.ts`) that exists neither from the root nor from the doc's folder. Default: false. */
	paths?: boolean | DocPathsCheckConfig;
}

export interface DocPathsCheckConfig {
	/** Paths meant not to exist, such as a worked example or another repo's file. */
	exempt?: readonly DocPathExemption[];
}

export interface DocPathExemption {
	/** Glob of the docs it applies to; `**` for every doc. */
	file: string;
	/** The exact backticked path. Unset: every path in those docs. */
	path?: string;
	/** Why the path is meant to be missing. */
	reason: string;
}

/** What a {@link PredeployConfig} hook is handed. */
export interface PredeployContext {
	/** Monorepo root. */
	root: string;
	/** The deploy environment's name (`staging`, `production`, a PR branch). */
	environment: string;
	production: boolean;
	/** Run a shell command from the root (or `cwd`); throws on a nonzero exit. */
	exec: (command: string, options?: { cwd?: string }) => Promise<void>;
}

/**
 * `buncargo predeploy`: the one-off step a host (Railway, Fly) runs before each
 * deploy. It applies migrations, then seeds when `seed` asks for it.
 */
export interface PredeployConfig {
	/**
	 * Variables naming the deploy environment, first set wins. Default:
	 * `["SECRETS_ENV", "NODE_ENV"]`. With none set it is `dev`, and never seeded.
	 */
	environmentVars?: readonly string[];
	/** Environment names that are never seeded. Default: `["prod", "production"]`. */
	production?: readonly string[];
	/**
	 * The only environment names that are seeded, e.g. `["staging", "preview"]`.
	 * Default: every named environment outside `production`.
	 */
	seedIn?: readonly string[];
	/** What to seed outside production: a command run from the root, or `true` for the dev `seed.command`. Default: nothing. */
	seed?: true | string;
	/**
	 * Retry a migration whose output contains `match`. Default: Postgres's
	 * "remaining connection slots are reserved", which clears once the previous
	 * deploy's pool closes, 20 attempts 15 s apart. `false` fails at once.
	 */
	retry?: false | { match?: string; attempts?: number; delayMs?: number };
	beforeMigrate?: (ctx: PredeployContext) => void | Promise<void>;
	afterMigrate?: (ctx: PredeployContext) => void | Promise<void>;
	/** After seeding, or after migrations when nothing was seeded. */
	afterSeed?: (ctx: PredeployContext) => void | Promise<void>;
	/** When a step fails, before `predeploy` exits nonzero. What it throws is printed; the deploy still fails. */
	onFailure?: (
		ctx: PredeployContext,
		failure: PredeployFailure,
	) => void | Promise<void>;
}

/** What {@link PredeployConfig.onFailure} is told about the failed step. */
export interface PredeployFailure {
	step: "beforeMigrate" | "migrate" | "afterMigrate" | "seed" | "afterSeed";
	/** The migration's `name`, when `step` is `migrate`. */
	migration?: string;
	/** The error `predeploy` prints. */
	message: string;
	/**
	 * The migration Prisma recorded as failed (P3009, P3018): every later deploy
	 * stops at it until `prisma migrate resolve` runs. Never set with Prisma 8.
	 */
	failedPrismaMigration?: string;
}

/** Shared fields of {@link ProfileConfig}. */
interface ProfileConfigBase<
	TServices extends Record<string, ServiceConfig>,
	TApps extends Record<string, AppConfig>,
	TLinks extends Record<string, LinkConfig>,
	TServiceKey extends string,
	TAppKey extends string,
> {
	description?: string;
	/** Require the local HTTPS proxy for all planned names. Fail dev if any are unavailable. */
	requireLocalHttps?: boolean;
	/** Shared env overlay (static values or builder) applied on top of `config.env` when this profile is active. */
	env?: EnvValues | EnvVarsBuilder<TServices, TApps, EnvValues, TLinks>;
	/** Infisical scope override merged over config-level `secrets` (or `false` to disable secrets) when this profile is active. */
	secrets?: SecretsScopeInput | false;
	/** Per-link overrides for this profile (`false` disables a link; object overrides `required`, `apps`, `services`, `onChange`, `profile`). */
	links?: [Extract<keyof TLinks, string>] extends [never]
		? Record<string, never>
		: Partial<Record<Extract<keyof TLinks, string>, ProfileLinkOverride>>;
	/** Egress guard override for this profile (`false` disables a top-level `egressGuard`). */
	egressGuard?: EgressGuardOption;
	/** Tasks this profile adds to the config's, by name; the same name replaces one, `false` removes it. */
	tasks?: Record<string, TaskConfig<TServiceKey, TAppKey> | false>;
}

/** A named profile for `buncargo dev --profile=<name>` (app selection, env, secrets, egressGuard, tasks, integrations and link overrides). */
export type ProfileConfig<
	TAppKey extends string = string,
	TServices extends Record<string, ServiceConfig> = Record<
		string,
		ServiceConfig
	>,
	TApps extends Record<string, AppConfig> = Record<string, AppConfig>,
	TLinks extends Record<string, LinkConfig> = Record<string, LinkConfig>,
	TServiceKey extends string = Extract<keyof TServices, string>,
	TIntegrationOptions extends object = Record<string, object>,
> = ProfileConfigBase<TServices, TApps, TLinks, TServiceKey, TAppKey> &
	(
		| {
				/** Apps to run, plus their `requiredApps`. `"all"`, or leaving it out, runs every app. */
				apps?: readonly TAppKey[] | "all";
				/** Disable every top-level integration when set to `false`. */
				integrations?: false;
		  }
		| {
				/**
				 * An array replaces integrations with the same `name` and appends
				 * new ones. An object merges options over a configured one's own:
				 * `{ firebase: { emulators: ["auth"] } }`.
				 */
				integrations:
					| readonly BuncargoIntegration<IntegrationAdds>[]
					| ProfileIntegrationOptions<TIntegrationOptions>;
				/** Apps to run, plus their `requiredApps`, including apps contributed by profile `integrations`; `"all"` runs every app. */
				apps?: readonly (TAppKey | (string & {}))[] | "all";
		  }
	);
