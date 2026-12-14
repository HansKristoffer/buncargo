import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type TS from "typescript";
import { type ClassicTypescript, loadTypescript } from "./load-typescript";
import {
	isInNodeModules,
	isOutsideRoot,
	nearestTsconfig,
	resolveRoot,
	toPosixPath,
} from "./paths";
import type { ImportGraph, InspectImportGraphOptions } from "./types";

function packageName(specifier: string): string {
	const parts = specifier.split("/");
	if (specifier.startsWith("@") && parts.length >= 2) {
		return `${parts[0]}/${parts[1]}`;
	}
	return parts[0] ?? specifier;
}

function defaultCompilerOptions(ts: ClassicTypescript): TS.CompilerOptions {
	return {
		target: ts.ScriptTarget.Latest,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		allowImportingTsExtensions: true,
		resolveJsonModule: true,
	};
}

function loadCompilerOptions(
	ts: ClassicTypescript,
	rootDir: string,
	entryFile: string,
	explicitTsconfig: string | undefined,
): TS.CompilerOptions {
	const tsconfigPath =
		explicitTsconfig !== undefined
			? resolve(rootDir, explicitTsconfig)
			: nearestTsconfig(rootDir, entryFile);

	if (tsconfigPath === undefined) {
		return defaultCompilerOptions(ts);
	}

	if (!existsSync(tsconfigPath)) {
		const message = `tsconfig not found at ${tsconfigPath} (root: ${rootDir})`;
		throw new Error(message);
	}

	let diagnosticMessage = "";
	const host: TS.ParseConfigFileHost = {
		...ts.sys,
		// Only `options` is used; skip walking the repo to build `fileNames`.
		readDirectory: () => [],
		onUnRecoverableConfigFileDiagnostic(diagnostic) {
			diagnosticMessage = ts.flattenDiagnosticMessageText(
				diagnostic.messageText,
				"\n",
			);
		},
	};
	const parsed = ts.getParsedCommandLineOfConfigFile(tsconfigPath, {}, host);
	if (!parsed) {
		const detail = diagnosticMessage ? `: ${diagnosticMessage}` : "";
		const message = `Failed to parse tsconfig at ${tsconfigPath}${detail}`;
		throw new Error(message);
	}

	return parsed.options;
}

/**
 * Walks every import of `entry` (static, `import type`, re-exports, dynamic `import()`)
 * using classic TypeScript module resolution (`ts.preProcessFile` + `ts.resolveModuleName`).
 */
export async function inspectImportGraph(
	options: InspectImportGraphOptions,
): Promise<ImportGraph> {
	const rootDir = resolveRoot(options.root);
	const ts = await loadTypescript(rootDir);

	const entryCandidate = resolve(rootDir, options.entry);
	if (!existsSync(entryCandidate)) {
		const message = `Import graph entry does not exist: ${entryCandidate} (root: ${rootDir})`;
		throw new Error(message);
	}

	const entryFile = realpathSync(entryCandidate);
	const compilerOptions = loadCompilerOptions(
		ts,
		rootDir,
		entryFile,
		options.tsconfig,
	);
	// Share lookups between importers during this walk only. A later check
	// must see edits to sources, package metadata and previously missing files.
	const resolutions = ts.createModuleResolutionCache(
		rootDir,
		(name) => (ts.sys.useCaseSensitiveFileNames ? name : name.toLowerCase()),
		compilerOptions,
	);

	const files = new Set<string>();
	const external = new Set<string>();
	const outside = new Set<string>();
	const queue = [entryFile];

	for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
		const canonicalKey = toPosixPath(resolve(file));
		if (files.has(canonicalKey)) continue;
		files.add(canonicalKey);

		const sourceText = ts.sys.readFile(file) ?? "";
		const { importedFiles } = ts.preProcessFile(sourceText, true, true);

		for (const { fileName: specifier } of importedFiles) {
			const resolved = ts.resolveModuleName(
				specifier,
				file,
				compilerOptions,
				ts.sys,
				resolutions,
			).resolvedModule;
			const resolvedPath = resolved?.resolvedFileName;

			if (resolvedPath) {
				const isExternalModule =
					resolved.isExternalLibraryImport || isInNodeModules(resolvedPath);
				if (isExternalModule) {
					external.add(packageName(specifier));
				} else if (isOutsideRoot(rootDir, resolvedPath)) {
					outside.add(toPosixPath(relative(rootDir, resolvedPath)));
				} else {
					queue.push(resolvedPath);
				}
				continue;
			}

			const isRelativeOrAbsolute =
				specifier.startsWith(".") || isAbsolute(specifier);
			if (isRelativeOrAbsolute) {
				const unresolvedTarget = resolve(dirname(file), specifier);
				if (isOutsideRoot(rootDir, unresolvedTarget)) {
					outside.add(toPosixPath(relative(rootDir, unresolvedTarget)));
				}
			} else {
				external.add(packageName(specifier));
			}
		}
	}

	return {
		files: [...files]
			.map((file) => toPosixPath(relative(rootDir, file)))
			.sort(),
		external: [...external].sort(),
		outside: [...outside].sort(),
	};
}
