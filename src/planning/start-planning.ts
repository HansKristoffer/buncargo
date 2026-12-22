import { must, pick } from "hanzio";
import type { DockerComposeNode, ResolvedApp, ResolvedService } from "../types";

export interface StartPlan {
	appNames: string[];
	apps: Record<string, ResolvedApp>;
	requiredServiceKeys: string[];
}

export function getComposeServiceName(
	services: Readonly<Record<string, ResolvedService>>,
	serviceKey: string,
): string {
	return must(services[serviceKey], `Unknown service key "${serviceKey}"`)
		.serviceName;
}

export function resolveComposeServiceNames(
	services: Readonly<Record<string, ResolvedService>>,
	serviceKeys: string[],
): string[] {
	return serviceKeys.map((serviceKey) =>
		getComposeServiceName(services, serviceKey),
	);
}

/** Throws for a name in `onlyApps` that is not one of `apps`' keys. */
export function assertOnlyAppNames(
	apps: Readonly<Record<string, unknown>>,
	onlyApps: readonly string[] | undefined,
): void {
	const unknown = (onlyApps ?? []).filter((name) => !Object.hasOwn(apps, name));
	if (unknown.length > 0) {
		throw new Error(`Unknown app name(s) in onlyApps: ${unknown.join(", ")}`);
	}
}

/**
 * `roots` and every app they reach over `edges`, each after the apps it
 * reaches (depth-first post-order). A name `apps` lacks is kept but not
 * followed, and a cycle is cut where it closes: validation reports both.
 */
export function appClosure<TApp>(
	apps: Readonly<Record<string, TApp>>,
	roots: readonly string[],
	edges: (app: TApp) => readonly string[] | undefined,
): string[] {
	const reached = new Set<string>();
	const ordered: string[] = [];
	const visit = (name: string): void => {
		if (reached.has(name)) return;
		reached.add(name);
		const app = apps[name];
		for (const dependency of (app && edges(app)) ?? []) visit(dependency);
		ordered.push(name);
	};
	for (const name of roots) visit(name);
	return ordered;
}

/**
 * The apps `seed` picks and every app that reaches one of them over `edges`,
 * transitively: what waits, directly or not, on an app `seed` holds back.
 */
export function appDependents<TApp>(
	apps: Readonly<Record<string, TApp>>,
	seed: (app: TApp) => boolean,
	edges: (app: TApp) => readonly string[] | undefined,
): Set<string> {
	const entries = Object.entries(apps);
	const reached = new Set(
		entries.filter(([, app]) => seed(app)).map(([name]) => name),
	);
	let grew = reached.size > 0;
	while (grew) {
		grew = false;
		for (const [name, app] of entries) {
			if (reached.has(name)) continue;
			if (edges(app)?.some((dependency) => reached.has(dependency))) {
				reached.add(name);
				grew = true;
			}
		}
	}
	return reached;
}

/**
 * The selected apps and what they need: `requiredApps` transitively, then the
 * apps they start after (with what those require). The config is validated,
 * so every edge names a known app and neither graph has a cycle.
 */
export function resolveSelectedApps(
	apps: Readonly<Record<string, ResolvedApp>>,
	onlyApps: string[] | undefined,
): Pick<StartPlan, "appNames" | "apps"> {
	assertOnlyAppNames(apps, onlyApps);

	const required = (app: ResolvedApp) => app.requiredApps;
	const appNames = appClosure(apps, onlyApps ?? Object.keys(apps), required);

	// `startAfter` selects too, but is a separate graph: `a` requiring `b` while
	// `b` starts after `a` is ordering, not a cycle. Walk until nothing is added.
	for (let index = 0; index < appNames.length; index++) {
		const after = apps[appNames[index]].startAfter ?? [];
		for (const name of appClosure(apps, after, required)) {
			if (!appNames.includes(name)) appNames.push(name);
		}
	}

	return { appNames, apps: pick(apps, appNames) };
}

const dependencyConditions: readonly string[] = [
	"service_started",
	"service_healthy",
	"service_completed_successfully",
];

/** Normalize Compose's short and long forms before walking dependency edges. */
function readServiceDependencies(
	serviceName: string,
	service: ResolvedService | undefined,
): [string, DockerComposeNode | undefined][] {
	const docker = service?.kind === "external" ? undefined : service?.docker;
	const raw = docker?.kind === "preset" ? docker.override : docker?.service;
	const dependencies = raw?.depends_on;

	if (dependencies === undefined) {
		return [];
	}

	if (Array.isArray(dependencies)) {
		if (dependencies.some((name) => typeof name !== "string")) {
			throw new Error(
				`Service "${serviceName}" has malformed Compose depends_on`,
			);
		}

		return dependencies.map((name) => [name, undefined]);
	}

	if (dependencies === null || typeof dependencies !== "object") {
		throw new Error(
			`Service "${serviceName}" has malformed Compose depends_on`,
		);
	}

	return Object.entries(dependencies).map(([name, definition]) => {
		if (
			definition !== undefined &&
			(definition === null ||
				typeof definition !== "object" ||
				Array.isArray(definition))
		) {
			throw new Error(
				`Service "${serviceName}" has malformed dependency on "${name}"`,
			);
		}

		const condition = definition?.condition;
		if (
			condition !== undefined &&
			!dependencyConditions.includes(String(condition))
		) {
			throw new Error(
				`Service "${serviceName}" has invalid dependency condition for "${name}"`,
			);
		}

		return [name, condition];
	});
}

/** The integration stack that runs a service, if one does. */
function stackOf(service: ResolvedService | undefined): string | undefined {
	return service?.kind === "external" ? service.stack : undefined;
}

/** Expand and validate Compose dependencies without resolving a runtime or model. */
export function resolveServiceDependencies(
	services: Readonly<Record<string, ResolvedService>>,
	keys: readonly string[],
): string[] {
	const selected = new Set(keys);

	// Compose dependencies are also selected resources, including aliases.
	const byComposeName = new Map(
		Object.entries(services).map(([key, service]) => [
			service.serviceName,
			key,
		]),
	);
	const visiting = new Set<string>();
	const visited = new Set<string>();

	function visitDependency(key: string): void {
		if (visited.has(key)) {
			return;
		}

		if (visiting.has(key)) {
			throw new Error(`Circular Compose dependency at service "${key}"`);
		}

		visiting.add(key);

		for (const [name, condition] of readServiceDependencies(
			key,
			services[key],
		)) {
			const dependency = byComposeName.get(name);
			if (!dependency) {
				throw new Error(
					`Service "${key}" depends on unknown Compose service "${name}"`,
				);
			}

			if (
				condition === "service_completed_successfully" &&
				services[dependency]?.kind !== "job"
			) {
				throw new Error(
					`Service "${key}" requires completion of "${dependency}", which must declare kind: "job"`,
				);
			}

			if (
				condition === "service_healthy" &&
				services[dependency]?.kind === "job"
			) {
				throw new Error(
					`Service "${key}" requires health from job "${dependency}"; use service_completed_successfully`,
				);
			}

			// An early service cannot wait for something intentionally started later.
			if (
				!services[key]?.afterPreparation &&
				services[dependency]?.afterPreparation
			) {
				throw new Error(
					`Service "${key}" depends on afterPreparation service "${dependency}" before preparation`,
				);
			}

			selected.add(dependency);
			visitDependency(dependency);
		}

		// One CLI starts a stack's services together, so selecting one selects
		// them all: its migrations and banner rows must not depend on which one
		// an app happened to name.
		const stack = stackOf(services[key]);
		if (stack) {
			for (const [sibling, service] of Object.entries(services)) {
				if (stackOf(service) === stack) selected.add(sibling);
			}
		}

		visiting.delete(key);
		visited.add(key);
	}

	for (const key of keys) {
		visitDependency(key);
	}

	return [...selected];
}

/**
 * The plan for a start: the selected apps and the services they need. With
 * `onlyServices` (`buncargo run`, `buncargo ci`), those services and their
 * Compose dependencies, and no apps.
 */
export function planStart(
	apps: Readonly<Record<string, ResolvedApp>>,
	services: Readonly<Record<string, ResolvedService>>,
	{
		onlyApps,
		onlyServices,
	}: { onlyApps?: string[]; onlyServices?: readonly string[] },
): StartPlan {
	if (onlyServices) {
		const unknown = onlyServices.filter((key) => !services[key]);
		if (unknown.length > 0) {
			throw new Error(`Unknown service name(s): ${unknown.join(", ")}`);
		}
		const requiredServiceKeys = resolveServiceDependencies(
			services,
			onlyServices,
		);
		return { appNames: [], apps: {}, requiredServiceKeys };
	}

	const selection = resolveSelectedApps(apps, onlyApps);
	// With no app to name them through `requiredServices`, a config of only
	// services is a run of all of them, not of none.
	const needed =
		Object.keys(apps).length === 0
			? Object.keys(services)
			: Object.values(selection.apps).flatMap(
					(app) => app.requiredServices ?? [],
				);
	return {
		...selection,
		requiredServiceKeys: resolveServiceDependencies(services, needed),
	};
}

/**
 * The first cycle in one app dependency graph (`requiredApps` or
 * `startAfter`), as `a -> b -> a`, if any. Edges to unknown apps are skipped;
 * validation reports those on their own.
 */
export function findCycle<TApp>(
	apps: Readonly<Record<string, TApp>>,
	edges: (app: TApp) => readonly string[] | undefined,
): string | undefined {
	const state = new Map<string, "visiting" | "done">();
	const stack: string[] = [];

	function visit(name: string): string | undefined {
		if (state.get(name) === "done") return undefined;
		if (state.get(name) === "visiting") {
			return [...stack.slice(stack.indexOf(name)), name].join(" -> ");
		}
		state.set(name, "visiting");
		stack.push(name);
		const app = apps[name];
		for (const dependency of (app && edges(app)) ?? []) {
			if (!apps[dependency]) continue;
			const cycle = visit(dependency);
			if (cycle) return cycle;
		}
		stack.pop();
		state.set(name, "done");
		return undefined;
	}

	for (const name of Object.keys(apps)) {
		const cycle = visit(name);
		if (cycle) return cycle;
	}
	return undefined;
}

/**
 * The command an app starts with: `prodCommand` in a production build, else
 * `devCommand`. Undefined for a port-only app that has neither.
 */
export function resolveStartCommand(
	config: ResolvedApp,
	productionBuild: boolean,
): string | undefined {
	const command = productionBuild
		? (config.prodCommand ?? config.devCommand)
		: config.devCommand;
	return command === false ? undefined : command;
}

/** The apps that have a command to run in this mode. */
export function startableApps(
	apps: Readonly<Record<string, ResolvedApp>>,
	productionBuild: boolean,
): Record<string, ResolvedApp> {
	return Object.fromEntries(
		Object.entries(apps).filter(
			([, app]) => resolveStartCommand(app, productionBuild) !== undefined,
		),
	);
}
