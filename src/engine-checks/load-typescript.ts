import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type TS from "typescript";

export type ClassicTypescript = typeof TS;

const REQUIRED_CLASSIC_APIS = [
	"createSourceFile",
	"createProgram",
	"preProcessFile",
	"resolveModuleName",
	"createModuleResolutionCache",
	"getParsedCommandLineOfConfigFile",
] as const;

const INSTALL_HINT =
	'Install classic TypeScript 5.7+ or 6.x (e.g. `bun add -d "typescript@^5.7.0"`).';

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function errorCode(error: unknown): string | undefined {
	return isRecord(error) && typeof error.code === "string"
		? error.code
		: undefined;
}

function isModuleNotFound(error: unknown): boolean {
	const code = errorCode(error);
	if (code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND") {
		return true;
	}
	const message = error instanceof Error ? error.message : "";
	return (
		message.includes("Cannot find package 'typescript'") ||
		message.includes("Cannot find module 'typescript'")
	);
}

function unwrapModule(loaded: unknown): Record<string, unknown> | undefined {
	if (!isRecord(loaded)) return undefined;
	if (typeof loaded.createSourceFile === "function") return loaded;
	if (isRecord(loaded.default)) return loaded.default;
	return loaded;
}

function missingClassicApis(candidate: Record<string, unknown>): string[] {
	const missing: string[] = [];
	for (const api of REQUIRED_CLASSIC_APIS) {
		if (typeof candidate[api] !== "function") missing.push(api);
	}
	const sys = candidate.sys;
	if (!isRecord(sys) || typeof sys.readFile !== "function") {
		missing.push("sys.readFile");
	}
	return missing;
}

function isClassicTypescript(
	candidate: Record<string, unknown>,
): candidate is Record<string, unknown> & ClassicTypescript {
	return missingClassicApis(candidate).length === 0;
}

function validateClassicTypescript(
	loaded: unknown,
	rootDir: string,
): ClassicTypescript {
	const candidate = unwrapModule(loaded);
	if (!candidate) {
		const message = `buncargo/engine-checks loaded an invalid "typescript" module from ${rootDir}. ${INSTALL_HINT}`;
		throw new Error(message);
	}

	if (!isClassicTypescript(candidate)) {
		const missing = missingClassicApis(candidate).join(", ");
		const version =
			typeof candidate.version === "string"
				? `typescript@${candidate.version}`
				: '"typescript"';
		const message = `buncargo/engine-checks requires the classic TypeScript 5/6 compiler API, but ${version} resolved from ${rootDir} is missing: ${missing} (TypeScript 7 does not expose the classic JS compiler API). ${INSTALL_HINT}`;
		throw new Error(message);
	}

	return candidate;
}

/**
 * Lazily loads classic TypeScript (5.x / 6.x) from the target repository `root`,
 * falling back to ESM `import("typescript")` when the target checkout does not
 * resolve one directly. Throws an actionable error if `typescript` is missing or
 * lacks the classic compiler API (for example, TypeScript 7).
 */
export async function loadTypescript(root: string): Promise<ClassicTypescript> {
	const rootDir = resolve(root);
	const anchor = join(rootDir, "package.json");

	let loaded: unknown;
	let resolvedFromRoot = false;
	try {
		const requireFromRoot = createRequire(anchor);
		try {
			loaded = requireFromRoot("typescript");
			resolvedFromRoot = true;
		} catch (error) {
			if (errorCode(error) === "ERR_REQUIRE_ESM") {
				const resolvedPath = requireFromRoot.resolve("typescript");
				loaded = await import(pathToFileURL(resolvedPath).href);
				resolvedFromRoot = true;
			} else {
				throw error;
			}
		}
	} catch (error) {
		if (!isModuleNotFound(error)) {
			const detail = error instanceof Error ? error.message : String(error);
			const message = `buncargo/engine-checks failed to load "typescript" from ${rootDir}: ${detail}. ${INSTALL_HINT}`;
			throw new Error(message, { cause: error });
		}
	}

	if (!resolvedFromRoot) {
		try {
			loaded = await import("typescript");
		} catch (error) {
			const message = `buncargo/engine-checks could not find the optional peer dependency "typescript" from ${rootDir}. ${INSTALL_HINT}`;
			throw new Error(message, { cause: error });
		}
	}

	return validateClassicTypescript(loaded, rootDir);
}
