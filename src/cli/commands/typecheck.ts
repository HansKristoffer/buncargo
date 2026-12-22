import { runName } from "../../core/check-passes";
import {
	formatCheckSlotWait,
	processCheckSlot,
	withCheckSlot,
} from "../../core/check-slots";
import { withSignal } from "../../core/deadline";
import { findMonorepoRoot } from "../../core/ports";
import { isCI } from "../../core/runtime-flags";
import { loadTypecheckConfig } from "../../loader/config-settings";
import { runWorkspaceTypecheck } from "../../typecheck";
import { changedFilesSince } from "../../typecheck/changed";
import { requestedTypecheckConcurrency } from "../../typecheck/scheduling";
import {
	BASE_EXITS,
	type CommandSpec,
	commaList,
	defineCommand,
	type Parsed,
	positiveIntegerValidator,
} from "../command-spec";
import { argumentsError, CliError } from "../errors";
import * as log from "../log";
import { runForwardingSignals } from "../signal-forward";

const TYPECHECK_SPEC = {
	name: "typecheck",
	summary: "Run TypeScript typecheck across workspaces",
	flags: {
		concurrency: {
			kind: "string",
			value: "N",
			description:
				"Max typecheck processes (default: CPUs, cap 4 local / 2 in CI)",
			validate: positiveIntegerValidator("--concurrency"),
		},
		only: {
			kind: "string",
			value: "<workspaces>",
			description:
				"Check only these workspaces (path or basename, comma-separated)",
		},
		group: {
			kind: "string",
			value: "<name>",
			description: "Check one of the config's typecheck.groups (CI runners)",
		},
		changed: {
			kind: "optional",
			value: "<ref>",
			description:
				"Check only workspaces changed since the merge base with <ref> (default: origin's default branch), and their dependents",
		},
		bail: {
			kind: "boolean",
			description:
				"Stop at the first workspace that fails instead of checking them all",
		},
		"no-reuse": {
			kind: "boolean",
			description:
				"Check every workspace again, even one that passed on this exact working tree",
		},
	},
	examples: [
		{
			command: "bunx buncargo typecheck",
			description: "Check every workspace plus the root config",
		},
		{
			command: "bunx buncargo typecheck --only=platform",
			description: "Check one workspace (path or basename)",
		},
		{
			command: "bunx buncargo typecheck --changed",
			description:
				"Check what this branch can break, uncommitted work included",
		},
		{
			command: "bunx buncargo typecheck --group=web",
			description: "Check one typecheck.groups selection, e.g. one CI job",
		},
		{
			command: "bunx buncargo typecheck --concurrency=2",
			description: "Cap overlapping typecheck processes",
		},
	],
} as const satisfies CommandSpec;

async function typecheck({
	values,
}: Parsed<typeof TYPECHECK_SPEC>): Promise<number> {
	const { changed, group: groupName } = values;
	const only = values.only === undefined ? undefined : commaList(values.only);

	const errors: string[] = [];
	if (only?.length === 0) {
		errors.push("--only requires at least one workspace name.");
	}
	if (changed && only) {
		errors.push("--changed and --only cannot be combined.");
	}
	if (groupName && only) {
		errors.push("--group and --only cannot be combined.");
	}
	if (errors.length > 0) throw argumentsError(errors, "typecheck");

	const root = findMonorepoRoot();
	// `typecheck` in dev.config.ts: directories discovery cannot see, and ones
	// to leave out.
	const settings = await loadTypecheckConfig(root);
	const [configError, ...configHints] = settings.errors;
	if (configError) throw new CliError(configError, configHints);
	if (settings.warning) log.warn(settings.warning);

	const { config } = settings;
	const groups = config?.groups ?? {};
	const group = groupName ? groups[groupName] : undefined;
	if (groupName && !group) {
		const known = Object.keys(groups);
		throw new CliError(`Unknown typecheck group: ${groupName}`, [
			known.length > 0
				? `Groups in dev.config.ts: ${known.join(", ")}`
				: "Declare one under typecheck.groups in dev.config.ts.",
		]);
	}

	const changedFiles =
		changed === undefined
			? undefined
			: changedFilesSince(root, changed === true ? undefined : changed);

	// Each check runs in its own process group, which the terminal's Ctrl-C does
	// not reach: the signal is forwarded, or every `tsc` would outlive this
	// process.
	return runForwardingSignals(async (signal) => {
		let exitCode = 1;
		try {
			const { success } = await runWorkspaceTypecheck({
				root,
				concurrency: requestedTypecheckConcurrency(
					values.concurrency === undefined
						? undefined
						: Number(values.concurrency),
					config?.concurrency,
					process.env,
				),
				only: only ?? (group?.only ? [...group.only] : undefined),
				include: config?.include,
				scripts: config?.scripts,
				exclude: [...(config?.exclude ?? []), ...(group?.exclude ?? [])],
				includeRootConfig: group?.rootConfig,
				changedFiles,
				signal,
				bail: values.bail,
				// CI checks what it was given: a runner that keeps its checkout must
				// not answer from an earlier job.
				reuse:
					values["no-reuse"] || isCI()
						? undefined
						: { by: runName(process.argv.slice(2)) },
				// A machine-wide slot: typechecks from many checkouts at once exhaust
				// memory. Taken only once a workspace has to be checked, so a run that
				// reuses every pass (the pre-commit hook after a green check) does not
				// queue behind them. The wait for one ends with the signal.
				slot: (run) =>
					withSignal(
						withCheckSlot("typecheck", run, {
							...processCheckSlot,
							onWait: (wait) => log.info(formatCheckSlotWait(wait)),
						}),
						signal,
					),
			});
			if (success) exitCode = 0;
		} catch (error) {
			// Interrupted: the signal's exit code says so.
			if (!signal.aborted) throw error;
		}
		return { exitCode, stdout: "", stderr: "" };
	});
}

export const typecheckCommand = defineCommand({
	spec: TYPECHECK_SPEC,
	exits: {
		...BASE_EXITS,
		1: "a workspace failed to typecheck, or bad arguments",
	},
	run: async (parsed) => process.exit(await typecheck(parsed)),
});
