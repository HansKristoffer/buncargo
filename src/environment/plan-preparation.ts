import { partition, pick } from "hanzio";
import { selectReactiveTasks } from "../core/process/reactive-tasks";
import { cliName } from "../core/runtime-flags";
import { startableApps } from "../planning";
import { resolvePrismaConfig } from "../prisma/config";
import { migrationsFor } from "../prisma/migrations-for";
import type {
	AnyDevConfig,
	MigrationConfig,
	ResolvedApp,
	ResolvedService,
	StartOptions,
} from "../types";
import type { StartSecretsSelection } from "./prefetch-secrets";

/** `prisma db push` in place of `migrate deploy`, for a throwaway database. */
export const PRISMA_DB_PUSH = "bunx --no-install prisma db push";

/** What a start's preparation does for one selection, decided before any of it runs. */
export interface PreparationPlan {
	/** In the order they run: Prisma's first, then `migrations`, each whose services are selected. */
	readonly migrations: MigrationConfig[];
	/** The Prisma database is selected: it gets its migration and generation. */
	readonly prismaSelected: boolean;
	readonly beforeMigrations: boolean;
	/** `afterContainersReady` runs: the selection brings up a service. */
	readonly afterContainersReady: boolean;
	/**
	 * The seed step runs: the seed's services (and `afterApps`, when set) are
	 * selected (any service, for a seed that names none, or for no seed, whose
	 * step then says so).
	 */
	readonly seedSelected: boolean;
	/** The seed runs beside the apps rather than before them. */
	readonly seedOverlaps: boolean;
	/** Prerequisite apps that must be ready before the seed runs (`seed.afterApps`). */
	readonly seedAfterApps: readonly string[] | undefined;
	/**
	 * `seed.afterApps` this selection does not start (a profile or `--apps`
	 * left them out): the seed is skipped, and the run says so.
	 */
	readonly seedMissingApps: readonly string[];
	/** When `seedAfterApps` is set, whether remaining apps wait for the seed. */
	readonly seedBeforeOtherApps: boolean;
	/** Up before the migrations; in containers-only mode, every selected service. */
	readonly earlyServices: Record<string, ResolvedService>;
	/** `afterPreparation` services: up once the migrations and the seed are done. */
	readonly lateServices: Record<string, ResolvedService>;
	/** The Infisical scopes the preparation and the apps read; none in containers-only mode. */
	readonly secrets: StartSecretsSelection | undefined;
}

export interface PreparationInput {
	readonly requiredServiceKeys: readonly string[];
	/** The apps the start spawns. */
	readonly apps: Record<string, ResolvedApp>;
	/** Checkout root, for integrations whose secret scopes fall back to `.infisical.json`. */
	readonly root?: string;
}

export interface PreparationOptions {
	readonly prepare: NonNullable<StartOptions["prepare"]>;
	readonly seed: NonNullable<StartOptions["seed"]>;
	readonly schema: NonNullable<StartOptions["schema"]>;
	/** Apps are spawned once preparation is done. */
	readonly spawn: boolean;
}

/**
 * Which preparation steps a selection gets. Omitted prerequisites prepare
 * whenever any service is selected; an explicit empty list opts into
 * preparation for app-only selections.
 */
export function planPreparation(
	config: Pick<
		AnyDevConfig,
		| "prisma"
		| "migrations"
		| "seed"
		| "hooks"
		| "secrets"
		| "integrations"
		| "tasks"
	>,
	services: Readonly<Record<string, ResolvedService>>,
	input: PreparationInput,
	options: PreparationOptions,
): PreparationPlan {
	const selected = input.requiredServiceKeys;
	const anySelected = selected.length > 0;

	// A step with no `requiredServices` runs whenever any service is selected.
	const prepared = (prerequisites?: readonly string[]) =>
		prerequisites
			? prerequisites.every((name) => selected.includes(name))
			: anySelected;

	const prismaSelected =
		config.prisma !== undefined &&
		selected.includes(resolvePrismaConfig(config.prisma).service);

	const push = options.schema === "push";
	const migrations = migrationsFor(config)
		.filter((migration) => prepared(migration.requiredServices))
		.map((migration) =>
			push && migration.name === "prisma"
				? { ...migration, command: PRISMA_DB_PUSH }
				: migration,
		);

	const { seed } = config;
	const spawnsApps = options.spawn && Object.keys(input.apps).length > 0;
	const afterApps = seed?.afterApps?.length ? seed.afterApps : undefined;
	const seedMissingApps = (afterApps ?? []).filter(
		(name) => !(name in input.apps),
	);
	// After its apps, a seed needs them and only the services it names.
	const seedSelected = afterApps
		? spawnsApps &&
			seedMissingApps.length === 0 &&
			prepared(seed?.requiredServices ?? [])
		: prepared(seed?.requiredServices);
	// It opted out of `beforeApps`, and no service waits for it to finish.
	const seedOverlaps =
		!afterApps &&
		seedSelected &&
		seed?.beforeApps === false &&
		options.seed === "auto" &&
		spawnsApps &&
		!selected.some((name) => services[name].afterPreparation);

	// Containers-only mode brings every selected service up at once.
	const containersOnly = options.prepare === "containers";
	const [lateNames, earlyNames] = partition(
		selected,
		(name) => !containersOnly && services[name].afterPreparation,
	);

	const preparesAll = options.prepare === "all";
	const integrationScopes = (
		preparesAll ? (config.integrations ?? []) : []
	).flatMap((integration) => {
		const scopes = integration.secretScopes?.({
			selectedApps: Object.keys(input.apps),
			root: input.root,
			defaults: config.secrets,
		});
		return (scopes ?? []).map((scope) => [integration.name, scope] as const);
	});
	const tasks =
		preparesAll && options.spawn
			? selectReactiveTasks(
					config.tasks,
					new Set(Object.keys(startableApps(input.apps, false))),
					new Set(selected),
				)
			: {};
	const taskScopes = Object.entries(tasks).flatMap(([name, task]) =>
		task.secrets ? [[`task:${name}`, task.secrets] as const] : [],
	);
	// A task naming neither a scope nor an app, whose scope is fetched already.
	const tasksUseDefaults = Object.values(tasks).some(
		(task) => task.secrets === undefined && task.app === undefined,
	);
	const extraScopes = [
		...integrationScopes,
		...(tasksUseDefaults && config.secrets
			? [["tasks", config.secrets] as const]
			: []),
		...taskScopes,
	];

	return {
		migrations,
		prismaSelected,
		beforeMigrations:
			config.hooks?.beforeMigrations !== undefined &&
			(config.prisma ? prismaSelected : anySelected),
		afterContainersReady:
			config.hooks?.afterContainersReady !== undefined && anySelected,
		seedSelected,
		seedOverlaps,
		seedAfterApps: seedSelected ? afterApps : undefined,
		seedMissingApps,
		seedBeforeOtherApps: seed?.beforeApps !== false,
		earlyServices: pick(services, earlyNames),
		lateServices: pick(services, lateNames),
		secrets: containersOnly
			? undefined
			: {
					apps: preparesAll ? input.apps : {},
					defaults: config.secrets,
					seed: seed?.secrets,
					includeSeed:
						preparesAll &&
						options.seed !== "skip" &&
						seed !== undefined &&
						seedSelected,
					migrations,
					extraScopes,
				},
	};
}

/**
 * The line a start prints when it skips the seed because its selection
 * (`selectedApps`) leaves out apps `seed.afterApps` waits for: the
 * selection with them added is the one that seeds.
 */
export function seedSkippedLine(
	missingApps: readonly string[],
	selectedApps: readonly string[],
): string {
	const bin = cliName();
	const plural = missingApps.length === 1 ? "" : "s";
	const names = missingApps.join(", ");
	const withMissing = [...selectedApps, ...missingApps].join(",");
	return `Seed skipped: seed.afterApps waits for app${plural} ${names}, which this run does not start. To seed, run \`${bin} dev --seed --apps=${withMissing}\`, or \`${bin} dev --seed\` without --apps or --profile.`;
}
