export type EngineAstRuleId =
	"no-unlisted-cast" | "no-default-switch" | "capability-owner" | "brand-owner";

export type CastAllowlistEntry = {
	readonly file: string;
	readonly function?: string;
	readonly reason: string;
};

export type EngineScanConfig = {
	/** Engine source directories (repo-relative). */
	readonly paths: readonly string[];
	readonly rules?: readonly EngineAstRuleId[];
	readonly castAllowlist?: readonly CastAllowlistEntry[];
	readonly brandOwners?: Readonly<Record<string, readonly string[]>>;
	/** Closed-union switch paths where `default:` is forbidden (defaults to `paths`). */
	readonly noDefaultSwitchPaths?: readonly string[];
};

export type EngineViolation = {
	readonly file: string;
	readonly line: number;
	readonly rule: EngineAstRuleId;
	readonly detail: string;
};

export type InspectImportGraphOptions = {
	readonly root: string;
	readonly entry: string;
	readonly tsconfig?: string;
};

export type ImportGraph = {
	readonly files: readonly string[];
	readonly external: readonly string[];
	readonly outside: readonly string[];
};

export const ALL_ENGINE_RULES: readonly EngineAstRuleId[] = [
	"no-unlisted-cast",
	"no-default-switch",
	"capability-owner",
	"brand-owner",
];
