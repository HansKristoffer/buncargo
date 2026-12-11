import { cliName, interpolateCliName } from "../../core/runtime-flags";
import {
	BASE_EXITS,
	commandUsage,
	defineCommand,
	formatExitCodeTable,
	type HelpRow,
} from "../command-spec";
import { CliError } from "../errors";
import { loadAllCommands } from "./registry";

async function commandRows(): Promise<string[]> {
	const binPrefix = `${cliName()} `;
	const rows: HelpRow[] = (await loadAllCommands()).map((command) => {
		if ("subcommands" in command) {
			const subcommands = Object.keys(command.subcommands).join(" | ");
			return {
				command: command.spec.usage ?? `${command.spec.name} <command>`,
				description: `${command.spec.summary} (${subcommands})`,
			};
		}

		const usage = commandUsage(command.spec);
		return {
			command: usage.startsWith(binPrefix)
				? usage.slice(binPrefix.length)
				: usage,
			description: command.spec.summary,
		};
	});

	const width = Math.max(...rows.map((row) => row.command.length));
	return rows.map((row) =>
		`  ${row.command.padEnd(width)}  ${row.description ?? ""}`.trimEnd(),
	);
}

/** The config's tasks and integration commands, which only it knows. */
async function configSections(): Promise<string> {
	const [
		{ integrationCommandRows, readAppliedConfig },
		{ applyProfileTasks, selectActiveProfile },
	] = await Promise.all([
		import("../integration-commands"),
		import("../../config"),
	]);
	const config = await readAppliedConfig();
	// Help reads the config, not a run: these are the `default` profile's
	// tasks, which `buncargo run` lists too when no run is active.
	const profile = selectActiveProfile(config?.profiles, undefined);
	const tasks = applyProfileTasks(config?.tasks, profile?.tasks) ?? {};
	const rows = (config?.integrations ?? []).flatMap(integrationCommandRows);
	const width = Math.max(0, ...rows.map((row) => row.command.length));

	let text = "";
	if (Object.keys(tasks).length > 0) {
		const { formatTaskRows } = await import("./run");
		text += `\nTASKS (bunx buncargo run <task>):\n${formatTaskRows(tasks).join("\n")}\n`;
	}
	if (rows.length > 0) {
		const lines = rows.map(
			(row) => `  ${row.command.padEnd(width)}  ${row.description}`,
		);
		text += `\nINTEGRATIONS:\n${lines.join("\n")}\n`;
	}

	return text;
}

async function showHelp(): Promise<void> {
	const [rows, sections] = await Promise.all([commandRows(), configSections()]);
	console.log(
		interpolateCliName(`
${cliName()} - Development environment CLI

USAGE:
  bunx buncargo [--config <path>] <command> [options]

COMMANDS:
${rows.join("\n")}

EXAMPLES:
  bunx buncargo dev                     # Start everything
  bunx buncargo dev api                 # Start only api, plus its requiredApps
  bunx buncargo dev --detach            # Start in the background, return once up
  bunx buncargo dev --expose            # Public quick tunnel for expose:true targets
  bunx buncargo dev --down              # Stop containers
  bunx buncargo status --json           # This checkout's runs, ports and containers
  bunx buncargo doctor                  # Diagnose common local-dev problems
  bunx buncargo env --get DATABASE_URL  # One raw value for scripts
  bunx buncargo run db:seed             # Run a task from dev.config.ts
  bunx buncargo ci --migrate -- bun test # Services + migrations in CI
  bunx buncargo help agents             # The guide for AI agents
${sections}
CONFIG:
  Create a dev.config.ts with a default export:

  import { defineDevConfig } from 'buncargo'

  export default defineDevConfig({
    projectPrefix: 'myapp',
    services: { ... },
    apps: { ... }
  })

Run "bunx buncargo <command> --help" for a command's options and exit codes.
`),
	);
}

export const helpCommand = defineCommand({
	spec: {
		name: "help",
		summary: "Show this help message, or the guide for AI agents",
		flags: {},
		args: [
			{ name: "agents", description: "The guide for AI agents" },
			{
				name: "<topic>",
				description: "One topic of it, or all; exits for the exit-code table",
			},
		],
	},
	exits: BASE_EXITS,
	run: async ({ positionals: [guide, topic] }) => {
		if (guide === undefined) {
			await showHelp();
			return 0;
		}
		if (guide !== "agents") {
			throw new CliError(`No help for "${guide}".`, [
				interpolateCliName(
					`Run "bunx buncargo ${guide} --help" for a command's options.`,
				),
			]);
		}

		const { agentsGuide } = await import("../agents-guide");
		const exitCodes =
			topic === "exits" || topic === "all"
				? formatExitCodeTable(await loadAllCommands())
				: undefined;
		console.log(agentsGuide(topic, exitCodes));
		return 0;
	},
});
