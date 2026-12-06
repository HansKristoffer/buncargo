// Pure scope helper imported directly so `src/index.ts` stays free of fetch/auth I/O.
import { mergeSecretsConfig } from "../core/secrets/scope";
import type {
	AnyDevConfig,
	AppConfig,
	DevConfig,
	EnvValues,
	EnvVarsBuilder,
	LinkConfig,
	ServiceConfig,
} from "../types";

type SharedEnvBuilder = EnvVarsBuilder<
	Record<string, ServiceConfig>,
	Record<string, AppConfig>
>;

/**
 * Compose a shared env builder with an override: both run, and the
 * override's keys win. An object override is a builder that returns it.
 * Replacing instead of composing would silently drop the base config's whole
 * shared env surface.
 */
export function composeEnv(
	base: ((...args: never[]) => EnvValues) | undefined,
	override: EnvValues | ((...args: never[]) => EnvValues) | undefined,
): SharedEnvBuilder | undefined {
	const baseFn = base as SharedEnvBuilder | undefined;
	if (override === undefined) return baseFn;
	const overrideFn: SharedEnvBuilder =
		typeof override === "function"
			? (override as SharedEnvBuilder)
			: () => override;
	if (!baseFn) return overrideFn;
	return (ports, urls, ctx) => ({
		...baseFn(ports, urls, ctx),
		...overrideFn(ports, urls, ctx),
	});
}

/** Both lists without repeats, staying `undefined` when neither side sets one. */
function mergeList(
	base: readonly string[] | undefined,
	override: readonly string[] | undefined,
): string[] | undefined {
	if (!base && !override) return undefined;
	return [...new Set([...(base ?? []), ...(override ?? [])])];
}

/** Merge two optional groups, staying `undefined` when neither side sets one. */
function mergeGroup<T extends object>(
	base: T | undefined,
	override: T | undefined,
): T | undefined {
	if (!base) return override;
	if (!override) return base;
	return { ...base, ...override };
}

/** Keys from the override replace the base, matching object spread at runtime. */
type Overlay<TBase, TOverride> = Omit<TBase, keyof TOverride> & TOverride;
// An unspecified overlay contributes no known names; a concrete override still does.
type KnownEnv<T> = string extends keyof T ? Record<never, never> : T;
type BaseApps<T extends AnyDevConfig> = NonNullable<T["apps"]>;
type BaseLinks<T extends AnyDevConfig> = NonNullable<T["links"]>;
type BaseEnv<T extends AnyDevConfig> =
	NonNullable<T["env"]> extends (...args: never[]) => infer R
		? Extract<R, EnvValues>
		: Record<never, never>;

/** Merge reusable configs without losing added app, service, link or environment keys. */
export function mergeConfigs<
	TBase extends AnyDevConfig,
	const TServices extends Record<string, ServiceConfig> = Record<never, never>,
	const TApps extends Record<string, AppConfig> = Record<never, never>,
	TEnv extends EnvValues = Record<never, never>,
	const TLinks extends Record<string, LinkConfig> = Record<never, never>,
>(
	base: TBase,
	overrides: Omit<
		Partial<
			DevConfig<
				Overlay<TBase["services"], TServices>,
				Overlay<BaseApps<TBase>, TApps>,
				TEnv,
				Overlay<BaseLinks<TBase>, TLinks>
			>
		>,
		"services" | "apps" | "links"
	> & { services?: TServices; apps?: TApps; links?: TLinks },
): DevConfig<
	Overlay<TBase["services"], TServices>,
	Overlay<BaseApps<TBase>, TApps>,
	Overlay<KnownEnv<BaseEnv<TBase>>, TEnv>,
	Overlay<BaseLinks<TBase>, TLinks>
>;
export function mergeConfigs(
	base: AnyDevConfig,
	overrides: Partial<AnyDevConfig>,
): AnyDevConfig {
	return {
		...base,
		...overrides,
		services: { ...base.services, ...overrides.services },
		apps: mergeGroup(base.apps, overrides.apps),
		links: mergeGroup(base.links, overrides.links),
		exportEnv: mergeList(base.exportEnv, overrides.exportEnv),
		env: composeEnv(base.env, overrides.env),
		hooks: mergeGroup(base.hooks, overrides.hooks),
		migrations: overrides.migrations ?? base.migrations,
		seed: overrides.seed ?? base.seed,
		options: mergeGroup(base.options, overrides.options),
		docker: mergeGroup(base.docker, overrides.docker),
		secrets: mergeSecretsConfig(base.secrets, overrides.secrets),
		tasks: mergeGroup(base.tasks, overrides.tasks),
		unsetEnv: mergeList(base.unsetEnv, overrides.unsetEnv),
		node: overrides.node ?? base.node,
		profiles: mergeGroup(base.profiles, overrides.profiles),
	};
}
