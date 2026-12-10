import { applyIntegrations } from "../config/integrations";
import { findMonorepoRoot } from "../core/ports";
import { evaluateConfigExport } from "../loader/evaluate-config";
import { resolveConfigLocation } from "../loader/find-config-file";
import type {
	AnyDevEnvironment,
	BuncargoIntegration,
	IntegrationConfig,
} from "../types";
import { CliError } from "./errors";

const BUILT_IN: Record<string, () => Promise<BuncargoIntegration>> = {
	expo: async () => (await import("../expo")).expo(),
	shopify: async () => (await import("../shopify")).shopify(),
};

/**
 * The config in reach with its integrations applied, or undefined.
 *
 * Imported rather than built into an environment: listing tasks and
 * integration commands needs names, not ports, and must not fail because a
 * port or Docker is unavailable. Anything that goes wrong reads as no config.
 */
export async function readAppliedConfig(): Promise<
	IntegrationConfig | undefined
> {
	let location: ReturnType<typeof resolveConfigLocation>;
	try {
		location = resolveConfigLocation(process.cwd());
	} catch {
		return undefined;
	}
	if (!location) return undefined;
	try {
		const mod = (await import(location.configPath)) as { default?: unknown };
		if (mod.default === undefined) return undefined;
		const config = evaluateConfigExport(
			mod.default,
			{ root: location.root, configDir: location.configDir },
			location.configPath,
		) as unknown as IntegrationConfig;
		return applyIntegrations(config, {
			root: location.root,
			external: location.external,
		});
	} catch {
		return undefined;
	}
}

async function resolveIntegration(
	name: string,
): Promise<BuncargoIntegration | undefined> {
	const configured = (await readAppliedConfig())?.integrations?.find(
		(integration) => integration.name === name,
	);
	return configured ?? (await BUILT_IN[name]?.());
}

/** Help lines for one integration's commands. */
export function integrationCommandRows(
	integration: BuncargoIntegration,
): { command: string; description: string }[] {
	return Object.entries(integration.commands ?? {}).map(([name, command]) => ({
		command: `${integration.name} ${command.usage ?? name}`,
		description: command.summary,
	}));
}

/**
 * Runs `buncargo <integration> <command>` and returns its exit code, or
 * `undefined` when no integration has this name.
 *
 * The configured instance wins, because its options (which toml, which app)
 * are what the command should act on. The built-in integrations also answer
 * without a config, so `buncargo expo sim` works from the menu bar, which runs
 * commands that only read the run registry.
 */
export async function runIntegrationCommand(
	name: string,
	args: string[],
): Promise<number | undefined> {
	const integration = await resolveIntegration(name);
	if (!integration) return undefined;

	const [commandName, ...rest] = args;
	const commands = integration.commands ?? {};
	const command = commandName ? commands[commandName] : undefined;
	if (!command) {
		const message = commandName
			? `Unknown ${name} command: ${commandName}`
			: `buncargo ${name} needs a command.`;
		const available = Object.keys(commands);
		const hints =
			available.length > 0
				? integrationCommandRows(integration).map(
						(row) => `buncargo ${row.command}  ${row.description}`,
					)
				: [`The ${name} integration has no commands.`];

		throw new CliError(message, hints);
	}

	return command.run({
		args: rest,
		root: findMonorepoRoot(),
		loadEnv: async () =>
			(await (await import("../loader")).loadDevEnv()) as AnyDevEnvironment,
	});
}
