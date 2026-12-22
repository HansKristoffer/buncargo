import { getErrorMessage } from "hanzio";
import { agentAwareProcessEnv } from "../core/child-env";
import { buncargoCli, type CliInvocation } from "../core/cli-entry";
import { EGRESS_GUARD_ENV_KEYS } from "../core/egress-guard/rules";
import { CONFIG_PATH_ENV, PORT_OFFSET_ENV } from "../core/runtime-flags";
import { shellQuote } from "../core/shell-quote";
import type { LinkInspection, ResolvedLinkConfig } from "../types";
import { CliError } from "./errors";

/** One missing linked repo scheduled to start via `buncargo dev --with-links`. */
interface PlannedLinkStart {
	readonly name: string;
	readonly targetRoot: string;
	readonly required: boolean;
	readonly profile?: string;
}

/**
 * Pick missing linked checkouts to start for one phase:
 * - `"before"`: `required: true` upstream links, started before this checkout.
 * - `"after"`: `required: false` downstream links, started once this checkout
 *   is ready in `runs.json`.
 *
 * Skips disabled, already-running, ambiguous, deleted-pin, mismatched-pin, or
 * pathless links so `--with-links` never guesses silently.
 */
export function planLinkedStarts(
	inspections: readonly LinkInspection[],
	linksConfig: Readonly<Record<string, ResolvedLinkConfig>> | undefined,
	phase: "before" | "after",
): PlannedLinkStart[] {
	const wantRequired = phase === "before";
	return inspections.flatMap((item) => {
		const { name, targetRoot, required } = item;
		const isMissing =
			item.status === "not-running" && required === wantRequired;
		if (!isMissing || item.pinMissing || item.pinProjectMismatch) return [];
		if (!targetRoot) return [];

		const profile = linksConfig?.[name]?.profile;
		return [{ name, targetRoot, required, profile }];
	});
}

/**
 * Command to start one linked checkout in the background.
 * Intentionally omits `--with-links` so bidirectional links (A <-> B) cannot
 * recurse into a startup cycle.
 */
export function buildLinkedStartArgv(
	cli: CliInvocation,
	target: Pick<PlannedLinkStart, "profile">,
): string[] {
	return [
		cli.program,
		...(cli.script ? [cli.script] : []),
		"dev",
		"--detach",
		...(target.profile ? [`--profile=${target.profile}`] : []),
	];
}

/**
 * Vars scoped to one checkout or active egress guard that must never bleed
 * into a linked repo started by `dev --with-links`.
 */
const LINKED_CHILD_STRIP_ENV = [
	CONFIG_PATH_ENV,
	PORT_OFFSET_ENV,
	"BUNCARGO_APP_NAME",
	"BUNCARGO_APP_HOSTNAME",
	...EGRESS_GUARD_ENV_KEYS,
] as const;

/**
 * Child environment for starting a linked checkout: {@link agentAwareProcessEnv}
 * (which already strips connect tokens and `BUNCARGO_DETACHED`) minus
 * {@link LINKED_CHILD_STRIP_ENV}.
 */
export function linkedStartEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env = agentAwareProcessEnv(baseEnv);
	for (const key of LINKED_CHILD_STRIP_ENV) {
		delete env[key];
	}
	return env;
}

interface StartLinkedOptions {
	readonly signal: AbortSignal;
	readonly onStart: (target: PlannedLinkStart) => void;
	readonly onDone: (target: PlannedLinkStart) => void;
	readonly onWarning: (message: string) => void;
	/** Test seams; default to this CLI and a real process. */
	readonly cli?: CliInvocation;
	readonly runSpawn?: typeof defaultSpawn;
}

async function defaultSpawn(
	argv: readonly string[],
	options: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal },
): Promise<{ exitCode: number; output: string }> {
	const { signal } = options;
	signal.throwIfAborted();
	const child = Bun.spawn([...argv], {
		cwd: options.cwd,
		env: options.env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const onAbort = () => {
		try {
			child.kill("SIGTERM");
		} catch {
			// Process already exited.
		}
	};
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		const [exitCode, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		return {
			exitCode,
			output: [stdout.trim(), stderr.trim()].filter(Boolean).join("\n"),
		};
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

/**
 * Start every planned linked checkout via `buncargo dev --detach` in its own
 * directory. Required (`before`) failures throw a {@link CliError}; optional
 * (`after`) failures report a warning so this checkout keeps running.
 */
export async function startLinkedCheckouts(
	targets: readonly PlannedLinkStart[],
	options: StartLinkedOptions,
): Promise<void> {
	const { signal, cli = buncargoCli(), runSpawn = defaultSpawn } = options;
	signal.throwIfAborted();
	const env = linkedStartEnv(process.env);

	// Independent linked repos boot concurrently so multi-repo startup waits
	// for the slowest companion rather than their sum.
	const results = await Promise.all(
		targets.map(async (target) => {
			options.onStart(target);

			const argv = buildLinkedStartArgv(cli, target);
			const spawned = runSpawn(argv, { cwd: target.targetRoot, env, signal });
			const outcome = await spawned.catch((error: unknown) => {
				if (signal.aborted) throw error;
				return { exitCode: 1, output: getErrorMessage(error) };
			});

			if (outcome.exitCode === 0) options.onDone(target);
			return { target, ...outcome };
		}),
	);
	// The stop killed the ones still starting: they did not fail.
	signal.throwIfAborted();

	for (const { target, exitCode, output } of results) {
		if (exitCode === 0) continue;

		const { name, targetRoot, profile } = target;
		const profileFlag = profile ? ` --profile=${shellQuote(profile)}` : "";
		const manualCmd = `cd ${shellQuote(targetRoot)} && bunx buncargo dev --detach${profileFlag}`;
		const lines = output.trim() ? output.trim().split("\n") : [];
		if (target.required) {
			throw new CliError(
				`Failed to start required linked repo "${name}" (${targetRoot}) with exit code ${exitCode}.`,
				[...lines.slice(-15), `Start it directly to inspect: \`${manualCmd}\``],
			);
		}

		const failure = `Could not start optional linked repo "${name}" (${targetRoot}, exit ${exitCode}). Start it manually with \`${manualCmd}\`.`;
		options.onWarning([failure, ...lines.slice(-5)].join("\n"));
	}
}
