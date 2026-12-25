import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { CONTAINER_RUNTIME_SELECTIONS } from "../../container-runtime/names";
import {
	formatCheckSlotWait,
	processCheckSlot,
	withCheckSlot,
} from "../../core/check-slots";
import { CI_PROJECT_SUFFIX } from "../../core/ports";
import { printStream, RunOutput } from "../../core/process/run-output";
import { prefixWidth } from "../../core/style";
import { WATCHDOG_IDLE_TIMEOUT_MS } from "../../core/watchdog-constants";
import {
	internalsOf,
	type Prepared,
	SeedFailedError,
	STDERR_OUTPUT,
} from "../../environment";
import { loadDevEnv } from "../../loader";
import { planStart, resolveSelectedApps } from "../../planning";
import type { AnyDevEnvironment, ExecResult } from "../../types";
import {
	BASE_EXITS,
	type CommandSpec,
	commaList,
	defineCommand,
	enumValidator,
	type Parsed,
} from "../command-spec";
import { CliError } from "../errors";
import * as log from "../log";
import { runForwardingSignals } from "../signal-forward";
import { seedSelectionError } from "../validate-dev-start";

const SCHEMA_MODES = ["migrate", "push"] as const;

/**
 * Say who removed the stack when a step failed because it was gone.
 *
 * Before the teardown, which would otherwise be the only sign: Compose's "No
 * resource found to remove", long after the command failed on a refused
 * connection.
 */
async function reportContainerLoss(
	env: Pick<AnyDevEnvironment, "explainMissingContainers">,
): Promise<void> {
	const loss = await env.explainMissingContainers();
	if (loss) log.warn(loss);
}

/**
 * The suffix one `buncargo ci` runs its stack under: `ci-<id>`, so two runs in
 * one checkout never share a project, plus a self-hosted runner's name, so
 * `docker ps` on a shared machine says whose stack it is.
 */
function ciSuffix(): string {
	const { RUNNER_ENVIRONMENT, RUNNER_NAME } = process.env;
	const runner =
		RUNNER_ENVIRONMENT === "self-hosted"
			? RUNNER_NAME?.toLowerCase().replace(/[^a-z0-9]+/g, "-")
			: undefined;
	const id = randomBytes(3).toString("hex");

	return [CI_PROJECT_SUFFIX, id, runner].filter(Boolean).join("-");
}

const CI_SPEC = {
	name: "ci",
	summary: "Start services in CI, prepare them, run a command, tear down",
	flags: {
		migrate: {
			kind: "boolean",
			description: "Run migrations (and Prisma generate) after services start",
		},
		seed: {
			kind: "boolean",
			description: "Run migrations, then the seed command",
		},
		schema: {
			kind: "string",
			value: "<migrate|push>",
			description:
				"How the Prisma schema is applied: its migrations, or `prisma db push` (Prisma 8: `db update`) without them (implies --migrate)",
			validate: enumValidator("--schema", SCHEMA_MODES),
		},
		"migrate-check": {
			kind: "boolean",
			description:
				"Fail (exit 2) when the Prisma schema has changes no migration contains, checked against a database of its own in this stack",
		},
		slot: {
			kind: "boolean",
			description:
				"Hold one of the machine's check slots from before the services start until teardown",
		},
		services: {
			kind: "string",
			value: "<names>",
			description: "Start only these services (default: every configured one)",
		},
		apps: {
			kind: "string",
			value: "<names>",
			description:
				"Start these apps (and their requiredApps) after preparation and wait until they are healthy",
		},
		profile: {
			kind: "string",
			value: "<name>",
			description:
				"Apply a profile's env and secrets overrides (default: the profile named default)",
		},
		build: {
			kind: "boolean",
			description:
				"With --apps: run their buildCommand, then their prodCommand instead of devCommand",
		},
		runtime: {
			kind: "string",
			value: "<docker|apple|auto>",
			description: "Container runtime backend (default: docker)",
			validate: enumValidator("--runtime", CONTAINER_RUNTIME_SELECTIONS),
		},
	},
	passthrough: "Command to run with the checkout environment",
	examples: [
		{
			command: "buncargo ci --migrate -- bun test",
			description: "Services up, migrations applied, tests, teardown",
		},
		{
			command: "buncargo ci --seed",
			description: "Check that migrations and the seed apply cleanly",
		},
		{
			command: "buncargo ci --schema=push --slot -- bun test",
			description:
				"A unit shard: the schema pushed, not migrated, inside a check slot",
		},
		{
			command: "buncargo ci --migrate-check",
			description: "Fail when the schema has changes no migration contains",
		},
		{
			command:
				"buncargo ci --seed --apps=api,web --build -- bunx playwright test",
			description:
				"E2E: services seeded, apps built, started and healthy, tests, teardown",
		},
	],
} as const satisfies CommandSpec;

/**
 * Local services in CI: start them, apply migrations and the seed with the
 * same config as local, check the migrations against the schema and start
 * apps when asked, run the command with the environment, tear down.
 *
 * Each run is its own stack, with its data on tmpfs: a CI run that leaves a
 * database behind leaks it into the next job on a reused runner, and one run
 * finishing must never take down another's. Returns the command's exit code,
 * the migration check's when it fails, or 0 when no command was given.
 */
export const ciCommand = defineCommand({
	spec: CI_SPEC,
	exits: {
		...BASE_EXITS,
		1: "preparation failed, an app failed to build or become healthy, or bad arguments; otherwise the command's own code",
		2: "--migrate-check: the schema has changes no migration contains (before any command runs)",
	},
	run: (parsed) => withStatusOnStderr(() => runCi(parsed)),
});

/**
 * Run `work` with `console.log` writing to stderr: a wrapper's stdout is the
 * wrapped command's alone. The environment reports to its own output (see
 * `runCi`); this covers what reports past it, the container runtime and
 * Prisma. The command itself writes to the inherited file descriptor.
 */
async function withStatusOnStderr<T>(work: () => Promise<T>): Promise<T> {
	const { log, info } = console;
	console.log = console.info = (...data: unknown[]) => console.error(...data);
	try {
		return await work();
	} finally {
		console.log = log;
		console.info = info;
	}
}

/** Refuse names the config lacks, listing the ones it has. */
function assertConfigured(
	kind: "app" | "service",
	names: readonly string[],
	configured: Readonly<Record<string, unknown>>,
): void {
	const unknown = names.filter((name) => !configured[name]);
	if (unknown.length === 0) return;

	throw new CliError(`Unknown ${kind}(s): ${unknown.join(", ")}`, [
		`Configured ${kind}s: ${Object.keys(configured).join(", ") || "none"}`,
	]);
}

async function runCi({
	values,
	passthrough: command,
}: Parsed<typeof CI_SPEC>): Promise<number> {
	const { migrate, seed, build } = values;
	const schemaPush = values.schema === "push";
	const migrateCheck = values["migrate-check"];

	// A stack of its own, under a name no other run has, with its data in
	// memory: tearing it down never reaches the checkout's dev database or
	// another `ci` run's services, and a run killed outright leaves no volume.
	const checkout = await loadDevEnv({
		containerRuntime: values.runtime,
		profile: values.profile,
	});
	const env = checkout.withSuffix(ciSuffix(), {
		data: "tmpfs",
		ports: "assigned",
	});

	// Its progress, and the output of the commands it runs for itself (Prisma
	// generate, the seed), on stderr.
	const pipeline = internalsOf(env);
	pipeline.reportTo(STDERR_OUTPUT);

	const prisma = env.prisma;
	const services =
		values.services === undefined
			? Object.keys(env.services)
			: commaList(values.services);
	assertConfigured("service", services, env.services);

	let prismaFlag: string | undefined;
	if (schemaPush) prismaFlag = "--schema=push";
	else if (migrateCheck) prismaFlag = "--migrate-check";

	if (prismaFlag && !prisma) {
		throw new CliError(
			`${prismaFlag} needs a prisma block in your dev config.`,
		);
	}
	if (prisma && prismaFlag && !services.includes(prisma.service)) {
		throw new CliError(
			`${prismaFlag} needs the ${prisma.service} service, which --services leaves out.`,
		);
	}
	if (build && values.apps === undefined) {
		throw new CliError("--build needs --apps: it builds the apps it starts.");
	}

	const apps = values.apps === undefined ? [] : commaList(values.apps);
	assertConfigured("app", apps, env.apps);

	const seedConfig = pipeline.config.seed;
	const afterApps = seed ? (seedConfig?.afterApps ?? []) : [];
	const ciApps = [...new Set([...afterApps, ...apps])];
	// No containers selected: the apps are prepared and started on their own.
	const appOnly = services.length === 0 && ciApps.length > 0;

	if (seed) {
		if (!seedConfig) {
			throw new CliError("--seed needs a seed block in your dev config.");
		}
		const { requiredServiceKeys } = planStart(
			env.apps,
			env.services,
			appOnly ? { onlyApps: ciApps } : { onlyServices: services },
		);
		const error = seedSelectionError(
			seedConfig,
			requiredServiceKeys,
			env,
			resolveSelectedApps(env.apps, ciApps).apps,
		);
		// Its hints are about `dev`, where --apps picks the services.
		if (error) {
			throw new CliError(error.message, [
				"Name the services it needs in --services, or leave --services out to start every one.",
				"A seed that needs no service says so with seed.requiredServices: [].",
			]);
		}
	}

	// Unless `docker.generatedFile` names one file for every stack.
	const ownComposeFile =
		env.composeFile !== checkout.composeFile
			? resolve(env.root, env.composeFile)
			: undefined;

	const runCommand = async (signal: AbortSignal): Promise<ExecResult> => {
		if (command.length === 0) return exited(0);

		// The command gets no shared scope: a CI job should not need Infisical
		// access for its tests. Migrations and the seed still get their own scopes.
		const result = await env.exec(command, {
			secrets: false,
			verbose: true,
			throwOnError: false,
			signal,
		});
		if (result.exitCode !== 0 && !signal.aborted) {
			await reportContainerLoss(env);
		}

		return result;
	};

	const seedFailed = async (exitCode: number): Promise<ExecResult> => {
		await reportContainerLoss(env);
		return exited(exitCode || 1);
	};

	/**
	 * Start `prepared`'s apps in one session, a `seed.afterApps` seed included
	 * (it runs once its prerequisites are up, before the apps that wait for
	 * it), their output and the seed's on stderr; then run the command.
	 */
	const runWithApps = async (
		prepared: Prepared,
		appNames: readonly string[],
		signal: AbortSignal,
		reactiveTasks?: false,
	): Promise<ExecResult> => {
		const output = new RunOutput({ terminals: "pipe" });
		const unsubscribe = printStream(output, {
			width: prefixWidth([...appNames, "seed"]),
			write: (text) => process.stderr.write(text),
		});
		try {
			try {
				await pipeline.seedWithPrerequisites(prepared, {
					signal,
					open: () => output,
					reactiveTasks,
				});
			} catch (error) {
				if (!(error instanceof SeedFailedError)) throw error;
				return await seedFailed(error.exitCode);
			}

			return await runCommand(signal);
		} finally {
			unsubscribe();
			output.dispose();
		}
	};

	/** How the stack is prepared and held, with containers or without. */
	const stack = {
		prepare: migrate || seed || schemaPush ? "all" : "containers",
		schema: schemaPush ? "push" : "migrate",
		// A hold, unlike a library run's keep-forever default: a run killed
		// outright (`SIGKILL`) cannot tear down, and with no hold the sweep keeps
		// its stack for as long as the checkout exists. Explicit, so a config's
		// `autoShutdown: false`, which is about dev containers, does not keep a
		// ci stack.
		claim: { idleTimeoutMs: WATCHDOG_IDLE_TIMEOUT_MS },
		// This process tears the containers down itself, and a CI runner is
		// thrown away after the job anyway.
		watchdog: false,
	} as const;

	// The teardown runs inside the signal scope: a second Ctrl-C, or the
	// runner's SIGTERM after its SIGINT, arriving while the stack comes down
	// would otherwise kill this process half way and leave the stack. The
	// containers' own commands run in their own process group, so the
	// terminal's signal does not reach them.
	const run = () =>
		runForwardingSignals(async (signal) => {
			try {
				// Prepared over `ciApps` so their ports, extraPorts included, are
				// probed.
				if (appOnly) {
					try {
						const prepared = await pipeline.prepare({
							...stack,
							onlyApps: ciApps,
							startServers: true,
							seed: seed ? "force" : "skip",
							productionBuild: build,
							signal,
						});
						if (
							prepared.seed.kind === "ran" &&
							prepared.seed.outcome.status === "failed"
						) {
							return await seedFailed(prepared.seed.outcome.result.exitCode);
						}
						return await runWithApps(prepared, ciApps, signal, false);
					} finally {
						await env.stop({ removeVolumes: true });
					}
				}

				return await env.withServices(
					services,
					{
						...stack,
						// Forced: `seed.check` is for skipping a seed on a warm local
						// database, and a CI database is never warm. When `seed.afterApps`
						// is set, seeding runs inside the app session below instead.
						seed: seed && afterApps.length === 0 ? "force" : "skip",
						after: { stop: { removeVolumes: true } },
						signal,
					},
					async ({ seed: seeded }) => {
						if (seeded?.status === "failed") {
							return seedFailed(seeded.result.exitCode);
						}

						// Inside this stack, so the shadow database is thrown away with
						// it and the checkout's dev stack is never started.
						if (prisma && migrateCheck) {
							const drift = await prisma.migrateCheck();
							if (drift !== 0) return exited(drift);
						}

						if (ciApps.length === 0) return runCommand(signal);

						const selected = resolveSelectedApps(env.apps, ciApps);
						const appNames = Object.keys(selected.apps);
						const appPrepared: Prepared = {
							selection: { appNames, requiredServiceKeys: services },
							apps: selected.apps,
							hasServices: services.length > 0,
							productionBuild: build,
							verbose: true,
							watchdog: false,
							seed:
								afterApps.length > 0
									? {
											kind: "after-apps",
											apps: afterApps,
											beforeOtherApps: true,
											force: true,
										}
									: { kind: "none" },
						};
						return runWithApps(appPrepared, appNames, signal);
					},
				);
			} catch (error) {
				// Interrupted before the command: the signal's exit code says so.
				if (signal.aborted) return exited(1);
				throw error;
			} finally {
				if (ownComposeFile) rmSync(ownComposeFile, { force: true });
			}
		});

	if (!values.slot) return run();

	return withCheckSlot(["ci", ...command].join(" ").slice(0, 60), run, {
		...processCheckSlot,
		onWait: (wait) => console.error(formatCheckSlotWait(wait)),
	});
}

function exited(exitCode: number): ExecResult {
	return { exitCode, stdout: "", stderr: "" };
}
