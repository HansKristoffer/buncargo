import { relative } from "node:path";
import type TS from "typescript";
import { type ClassicTypescript, loadTypescript } from "./load-typescript";
import {
	collectSourceFiles,
	isInNodeModules,
	matchesAnyPrefix,
	nearestTsconfig,
	normalizeRepoPath,
	resolveRoot,
	toPosixPath,
} from "./paths";
import {
	ALL_ENGINE_RULES,
	type CastAllowlistEntry,
	type EngineAstRuleId,
	type EngineScanConfig,
	type EngineViolation,
} from "./types";

const ID_MINTER_LIST = [
	"asId",
	"zId",
	"createZId",
	"parseId",
	"safeParseId",
] as const;

const ID_MINTERS = new Set<string>(ID_MINTER_LIST);

const ID_FIRST_ARG_MINTERS = new Set([
	"zId",
	"createZId",
	"parseId",
	"safeParseId",
]);

const CLONE_OR_ASSIGN_CALLEES = new Set([
	"Object.assign",
	"structuredClone",
	"globalThis.structuredClone",
]);

type NormalizedAllowlistEntry = {
	readonly file: string;
	readonly function: string | undefined;
};

type Capability = {
	readonly name: string;
	readonly owners: readonly string[];
	readonly brands: ReadonlySet<string>;
	readonly symbol: TS.Symbol | undefined;
};

type ReportViolation = (
	rule: EngineAstRuleId,
	node: TS.Node,
	detail: string,
) => void;

function defaultCompilerOptions(ts: ClassicTypescript): TS.CompilerOptions {
	return {
		target: ts.ScriptTarget.Latest,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		jsx: ts.JsxEmit.Preserve,
		strict: true,
		noEmit: true,
		skipLibCheck: true,
	};
}

function compilerOptionsFor(
	ts: ClassicTypescript,
	tsconfigPath: string,
	cache: Map<string, TS.CompilerOptions>,
): TS.CompilerOptions {
	const cached = cache.get(tsconfigPath);
	if (cached) return cached;

	const options =
		tsconfigPath === ""
			? defaultCompilerOptions(ts)
			: {
					...(ts.getParsedCommandLineOfConfigFile(
						tsconfigPath,
						{},
						{
							...ts.sys,
							// Only `options` is used; skip walking the repo to build `fileNames`.
							readDirectory: () => [],
							onUnRecoverableConfigFileDiagnostic: () => {},
						},
					)?.options ?? defaultCompilerOptions(ts)),
					noEmit: true,
				};

	cache.set(tsconfigPath, options);
	return options;
}

function jsDocTagValues(
	ts: ClassicTypescript,
	node: TS.Node,
	tagName: string,
): string[] {
	return ts
		.getJSDocTags(node)
		.filter((tag) => tag.tagName.text === tagName)
		.flatMap((tag) => {
			const raw = (ts.getTextOfJSDocComment(tag.comment) ?? "").trim();
			return raw
				.split(",")
				.map((part) => part.trim())
				.filter(Boolean);
		});
}

function declaredBrandKeys(
	ts: ClassicTypescript,
	checker: TS.TypeChecker,
	node: TS.Node,
): string[] {
	// Most types/interfaces declare no computed identifier properties; skip
	// TypeChecker property expansion until at least one candidate exists.
	const candidates: Array<{
		child: TS.PropertySignature | TS.PropertyDeclaration;
		nameExpr: TS.Identifier;
	}> = [];
	const collect = (child: TS.Node) => {
		if (
			(ts.isPropertySignature(child) || ts.isPropertyDeclaration(child)) &&
			ts.isComputedPropertyName(child.name) &&
			ts.isIdentifier(child.name.expression)
		) {
			candidates.push({ child, nameExpr: child.name.expression });
		}
		ts.forEachChild(child, collect);
	};
	collect(node);
	if (candidates.length === 0) return [];

	const keys: string[] = [];
	let parentProperties: readonly TS.Symbol[] | undefined;
	for (const { child, nameExpr } of candidates) {
		const keyType = checker.getTypeAtLocation(nameExpr);
		if ((keyType.flags & ts.TypeFlags.UniqueESSymbol) === 0) continue;
		if (parentProperties === undefined) {
			parentProperties = checker.getPropertiesOfType(
				checker.getTypeAtLocation(node),
			);
		}
		const property = parentProperties.find(
			(prop) => prop.valueDeclaration === child,
		);
		if (property) keys.push(String(property.escapedName));
	}
	return keys;
}

function collectCapabilities(
	ts: ClassicTypescript,
	program: TS.Program,
	rel: (filePath: string) => string,
	inEnginePaths: (relFile: string) => boolean,
	reportUntagged: boolean,
	report: ReportViolation,
): Capability[] {
	const checker = program.getTypeChecker();
	const tagged: {
		node: TS.TypeAliasDeclaration | TS.InterfaceDeclaration;
		name: string;
		owners: string[];
		ownBrands: string[];
	}[] = [];

	for (const sourceFile of program.getSourceFiles()) {
		if (isInNodeModules(sourceFile.fileName)) continue;

		const relFile = rel(sourceFile.fileName);
		const shouldReportUntagged =
			reportUntagged && !sourceFile.isDeclarationFile && inEnginePaths(relFile);

		const visit = (node: TS.Node) => {
			if (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) {
				const owners = jsDocTagValues(ts, node, "capabilityOwner").map(
					normalizeRepoPath,
				);
				const ownBrands = declaredBrandKeys(ts, checker, node);

				if (owners.length > 0) {
					tagged.push({ node, name: node.name.text, owners, ownBrands });
				} else if (ownBrands.length > 0 && shouldReportUntagged) {
					const detail = `${node.name.text} declares a unique-symbol brand without a @capabilityOwner tag`;
					report("capability-owner", node, detail);
				}
			}

			ts.forEachChild(node, visit);
		};

		visit(sourceFile);
	}

	const allBrandKeys = new Set(tagged.flatMap((entry) => entry.ownBrands));

	return tagged.map(({ node, name, owners }) => {
		const type = checker.getTypeAtLocation(node);
		const brands = new Set(
			checker
				.getPropertiesOfType(type)
				.map((prop) => String(prop.escapedName))
				.filter((key) => allBrandKeys.has(key)),
		);
		return {
			name,
			owners,
			brands,
			symbol: checker.getSymbolAtLocation(node.name),
		};
	});
}

function isNamedFunctionMember(
	ts: ClassicTypescript,
	node: TS.Node,
): node is
	| TS.FunctionDeclaration
	| TS.MethodDeclaration
	| TS.GetAccessorDeclaration
	| TS.SetAccessorDeclaration {
	return (
		ts.isFunctionDeclaration(node) ||
		ts.isMethodDeclaration(node) ||
		ts.isGetAccessorDeclaration(node) ||
		ts.isSetAccessorDeclaration(node)
	);
}

function isNamedDeclaration(
	ts: ClassicTypescript,
	node: TS.Node,
): node is
	| TS.FunctionDeclaration
	| TS.PropertySignature
	| TS.MethodSignature
	| TS.VariableDeclaration
	| TS.MethodDeclaration
	| TS.PropertyAssignment {
	return (
		ts.isFunctionDeclaration(node) ||
		ts.isPropertySignature(node) ||
		ts.isMethodSignature(node) ||
		ts.isVariableDeclaration(node) ||
		ts.isMethodDeclaration(node) ||
		ts.isPropertyAssignment(node)
	);
}

function isNamedBindingParent(
	ts: ClassicTypescript,
	node: TS.Node,
): node is
	TS.VariableDeclaration | TS.PropertyAssignment | TS.PropertyDeclaration {
	return (
		ts.isVariableDeclaration(node) ||
		ts.isPropertyAssignment(node) ||
		ts.isPropertyDeclaration(node)
	);
}

function isTypeAssertionNode(
	ts: ClassicTypescript,
	node: TS.Node,
): node is TS.AsExpression | TS.TypeAssertion {
	return ts.isAsExpression(node) || ts.isTypeAssertionExpression(node);
}

function enclosingFunctionNames(
	ts: ClassicTypescript,
	node: TS.Node,
): string[] {
	const names: string[] = [];
	for (
		let current: TS.Node | undefined = node.parent;
		current;
		current = current.parent
	) {
		if (
			isNamedFunctionMember(ts, current) &&
			current.name &&
			ts.isIdentifier(current.name)
		) {
			names.push(current.name.text);
			continue;
		}

		if (ts.isFunctionExpression(current) && current.name) {
			names.push(current.name.text);
		}

		const isFnValue =
			ts.isArrowFunction(current) || ts.isFunctionExpression(current);
		const parent = current.parent;
		if (
			isFnValue &&
			isNamedBindingParent(ts, parent) &&
			ts.isIdentifier(parent.name)
		) {
			names.push(parent.name.text);
		}
	}
	return names;
}

function isNestedTypeAssertion(ts: ClassicTypescript, node: TS.Node): boolean {
	let parent: TS.Node | undefined = node.parent;
	while (parent && ts.isParenthesizedExpression(parent)) {
		parent = parent.parent;
	}
	if (!parent || !isTypeAssertionNode(ts, parent)) return false;
	return !ts.isConstTypeReference(parent.type);
}

function isAllowlistedCast(
	file: string,
	enclosingNames: readonly string[],
	allowlist: readonly NormalizedAllowlistEntry[],
): boolean {
	return allowlist.some((entry) => {
		if (entry.file !== file) return false;
		if (entry.function === undefined) return true;
		return enclosingNames.includes(entry.function);
	});
}

function stringLiteralFromTypeNode(
	ts: ClassicTypescript,
	typeNode: TS.TypeNode | undefined,
): string | undefined {
	if (!typeNode || !ts.isLiteralTypeNode(typeNode)) return undefined;
	return ts.isStringLiteral(typeNode.literal)
		? typeNode.literal.text
		: undefined;
}

function rightmostIdentifier(
	ts: ClassicTypescript,
	entityName: TS.EntityName,
): string {
	return ts.isIdentifier(entityName) ? entityName.text : entityName.right.text;
}

function collectBrandsFromTypeNode(
	ts: ClassicTypescript,
	typeNode: TS.TypeNode,
	declaredBrands: ReadonlySet<string>,
	into: Set<string>,
): void {
	if (ts.isParenthesizedTypeNode(typeNode)) {
		collectBrandsFromTypeNode(ts, typeNode.type, declaredBrands, into);
		return;
	}
	if (ts.isUnionTypeNode(typeNode) || ts.isIntersectionTypeNode(typeNode)) {
		for (const member of typeNode.types) {
			collectBrandsFromTypeNode(ts, member, declaredBrands, into);
		}
		return;
	}
	if (!ts.isTypeReferenceNode(typeNode)) return;

	const refName = rightmostIdentifier(ts, typeNode.typeName);
	if (declaredBrands.has(refName)) into.add(refName);

	if (refName === "Id" || refName === "GenericId") {
		if (declaredBrands.has("Id")) into.add("Id");
		const brandArg = stringLiteralFromTypeNode(ts, typeNode.typeArguments?.[0]);
		if (brandArg && declaredBrands.has(brandArg)) into.add(brandArg);
	}
}

function collectBrandsFromType(
	checker: TS.TypeChecker,
	type: TS.Type,
	declaredBrands: ReadonlySet<string>,
	into: Set<string>,
): void {
	const visited = new Set<TS.Type>();

	const visit = (current: TS.Type) => {
		if (visited.has(current)) return;
		visited.add(current);

		for (const symbol of [current.aliasSymbol, current.getSymbol()]) {
			const symbolName = symbol?.name;
			if (!symbolName) continue;
			if (declaredBrands.has(symbolName)) into.add(symbolName);
			const isIdAlias = symbolName === "Id" || symbolName === "GenericId";
			if (isIdAlias && declaredBrands.has("Id")) into.add("Id");
		}

		if (current.isUnionOrIntersection()) {
			for (const member of current.types) visit(member);
		}

		for (const property of checker.getPropertiesOfType(current)) {
			if (!String(property.escapedName).startsWith("__@$brand")) continue;
			const brandRecord = checker.getTypeOfSymbol(property);
			for (const brandProp of checker.getPropertiesOfType(brandRecord)) {
				if (declaredBrands.has(brandProp.name)) into.add(brandProp.name);
			}
		}
	};

	visit(type);
}

function declaredNameOfNode(
	ts: ClassicTypescript,
	declaration: TS.Node | undefined,
): string | undefined {
	if (!declaration) return undefined;
	const isAnonymousFn =
		ts.isFunctionTypeNode(declaration) ||
		ts.isArrowFunction(declaration) ||
		ts.isFunctionExpression(declaration);
	const target = isAnonymousFn ? declaration.parent : declaration;
	if (!target) return undefined;

	if (
		isNamedDeclaration(ts, target) &&
		target.name &&
		ts.isIdentifier(target.name)
	) {
		return target.name.text;
	}
	return undefined;
}

function isDirectCallableDeclaration(
	ts: ClassicTypescript,
	decl: TS.Declaration,
): boolean {
	if (
		ts.isFunctionDeclaration(decl) ||
		ts.isMethodDeclaration(decl) ||
		ts.isMethodSignature(decl)
	) {
		return true;
	}
	if (ts.isVariableDeclaration(decl) && decl.initializer) {
		return (
			ts.isArrowFunction(decl.initializer) ||
			ts.isFunctionExpression(decl.initializer)
		);
	}
	return false;
}

function idMinterName(
	ts: ClassicTypescript,
	checker: TS.TypeChecker,
	node: TS.CallExpression,
): string | undefined {
	if (
		ts.isIdentifier(node.expression) &&
		ID_MINTERS.has(node.expression.text)
	) {
		return node.expression.text;
	}
	if (
		ts.isPropertyAccessExpression(node.expression) &&
		ID_MINTERS.has(node.expression.name.text)
	) {
		return node.expression.name.text;
	}

	// Fast path via O(1) symbol lookup: avoids running full overload & generic
	// signature resolution (`getResolvedSignature`) on every ordinary function
	// or method call in the codebase.
	const rawSymbol = checker.getSymbolAtLocation(node.expression);
	const symbol =
		rawSymbol && (rawSymbol.flags & ts.SymbolFlags.Alias) !== 0
			? checker.getAliasedSymbol(rawSymbol)
			: rawSymbol;
	if (symbol) {
		if (ID_MINTERS.has(symbol.name)) return symbol.name;
		const declarations = symbol.declarations;
		if (
			declarations &&
			declarations.length > 0 &&
			declarations.every((decl) => isDirectCallableDeclaration(ts, decl))
		) {
			return undefined;
		}
	}

	const sigDeclaration = checker.getResolvedSignature(node)?.declaration;
	const resolvedName = declaredNameOfNode(ts, sigDeclaration);
	if (resolvedName && ID_MINTERS.has(resolvedName)) return resolvedName;

	return undefined;
}

function checkDefaultSwitch(
	ts: ClassicTypescript,
	checker: TS.TypeChecker,
	node: TS.SwitchStatement,
	report: ReportViolation,
): void {
	const defaultClause = node.caseBlock.clauses.find(ts.isDefaultClause);
	if (!defaultClause) return;

	const closedMemberFlags =
		ts.TypeFlags.StringLiteral |
		ts.TypeFlags.NumberLiteral |
		ts.TypeFlags.BigIntLiteral |
		ts.TypeFlags.BooleanLiteral |
		ts.TypeFlags.EnumLiteral |
		ts.TypeFlags.Undefined |
		ts.TypeFlags.Null;

	const exprType = checker.getTypeAtLocation(node.expression);
	const members = exprType.isUnion() ? exprType.types : [exprType];
	const isClosedUnion =
		members.length > 0 &&
		members.every((member) => (member.flags & closedMemberFlags) !== 0);
	if (!isClosedUnion) return;

	const covered = new Set<TS.Type>();
	for (const clause of node.caseBlock.clauses) {
		if (!ts.isCaseClause(clause)) continue;
		const caseType = checker.getTypeAtLocation(clause.expression);
		const caseMembers = caseType.isUnion() ? caseType.types : [caseType];
		for (const member of caseMembers) covered.add(member);
	}

	const uncovered = members.filter((member) => !covered.has(member));
	if (uncovered.length === 0) return;

	const missingLabels = uncovered
		.map((member) => checker.typeToString(member))
		.join(" | ");
	const detail = `default: handles uncovered union members (${missingLabels}); handle each case explicitly`;
	report("no-default-switch", defaultClause, detail);
}

function findCapabilityViolation(
	capabilities: readonly Capability[],
	capabilityBrandKeys: ReadonlySet<string>,
	checker: TS.TypeChecker,
	type: TS.Type,
	file: string,
	what: string,
): string | undefined {
	const members = type.isUnion() ? type.types : [type];

	for (const member of members) {
		const memberBrands = new Set(
			checker
				.getPropertiesOfType(member)
				.map((prop) => String(prop.escapedName))
				.filter((key) => capabilityBrandKeys.has(key)),
		);

		if (memberBrands.size > 0) {
			const matched = capabilities.find(
				(cap) =>
					cap.brands.size === memberBrands.size &&
					[...memberBrands].every((brand) => cap.brands.has(brand)),
			);
			if (matched?.owners.includes(file)) continue;

			return matched
				? `${what} builds ${matched.name}; only ${matched.owners.join(", ")} may construct it`
				: `${what} builds a value with capability brands that match no single capability type`;
		}

		const aliasSymbol = member.aliasSymbol;
		const ownSymbol = member.getSymbol();
		if (!aliasSymbol && !ownSymbol) continue;

		const plainCap = capabilities.find(
			(cap) =>
				cap.brands.size === 0 &&
				cap.symbol !== undefined &&
				(cap.symbol === aliasSymbol || cap.symbol === ownSymbol),
		);
		if (plainCap && !plainCap.owners.includes(file)) {
			return `${what} builds ${plainCap.name}; only ${plainCap.owners.join(", ")} may construct it`;
		}
	}

	return undefined;
}

function scanProgram(
	ts: ClassicTypescript,
	program: TS.Program,
	rootNames: readonly string[],
	rootDir: string,
	config: {
		readonly paths: readonly string[];
		readonly noDefaultSwitchPaths: readonly string[];
		readonly enabledRules: ReadonlySet<EngineAstRuleId>;
		readonly castAllowlist: readonly NormalizedAllowlistEntry[];
		readonly brandOwners: ReadonlyMap<string, readonly string[]>;
	},
): EngineViolation[] {
	const checker = program.getTypeChecker();
	const violations: EngineViolation[] = [];
	const rel = (filePath: string) => toPosixPath(relative(rootDir, filePath));
	const inEnginePaths = (relFile: string) =>
		matchesAnyPrefix(relFile, config.paths);
	const inNoDefaultPaths = (relFile: string) =>
		matchesAnyPrefix(relFile, config.noDefaultSwitchPaths);

	const report: ReportViolation = (rule, node, detail) => {
		const sourceFile = node.getSourceFile();
		const pos = sourceFile.getLineAndCharacterOfPosition(
			node.getStart(sourceFile),
		);
		violations.push({
			file: rel(sourceFile.fileName),
			line: pos.line + 1,
			rule,
			detail,
		});
	};

	const rootSet = new Set(rootNames.map(toPosixPath));
	const targetSources = program
		.getSourceFiles()
		.filter((source) => rootSet.has(toPosixPath(source.fileName)));

	const checkCapabilities = config.enabledRules.has("capability-owner");
	const capabilities = checkCapabilities
		? collectCapabilities(ts, program, rel, inEnginePaths, true, report)
		: [];
	const hasCapabilities = checkCapabilities && capabilities.length > 0;
	const capabilityBrandKeys = new Set(
		capabilities.flatMap((cap) => [...cap.brands]),
	);

	const checkBrands =
		config.enabledRules.has("brand-owner") && config.brandOwners.size > 0;
	const declaredBrands = new Set(config.brandOwners.keys());
	// A call expression cannot resolve to an ID minter (directly or via alias)
	// unless at least one source file in the program mentions an ID minter name.
	const programHasIdMinters =
		checkBrands &&
		program
			.getSourceFiles()
			.some((sourceFile) =>
				ID_MINTER_LIST.some((name) => sourceFile.text.includes(name)),
			);

	const checkCasts = config.enabledRules.has("no-unlisted-cast");
	const checkSwitches = config.enabledRules.has("no-default-switch");

	const reportBrandIfUnowned = (
		node: TS.Node,
		brand: string,
		file: string,
		what: string,
	) => {
		const owners = config.brandOwners.get(brand);
		if (!owners || owners.includes(file)) return;
		const ownerLabel =
			owners.length > 0 ? owners.join(", ") : "none registered";
		const detail = `${what} mints ${brand} outside its owner (${ownerLabel})`;
		report("brand-owner", node, detail);
	};

	const checkCapabilityTypes = (
		node: TS.Node,
		types: readonly (TS.Type | undefined)[],
		file: string,
		what: string,
	) => {
		if (!checkCapabilities || capabilities.length === 0) return;
		for (const type of types) {
			if (!type) continue;
			const detail = findCapabilityViolation(
				capabilities,
				capabilityBrandKeys,
				checker,
				type,
				file,
				what,
			);
			if (detail) {
				report("capability-owner", node, detail);
				return;
			}
		}
	};

	for (const source of targetSources) {
		const file = rel(source.fileName);
		const checkCoreRules = inEnginePaths(file);
		const checkFileSwitches = checkSwitches && inNoDefaultPaths(file);

		const visit = (node: TS.Node) => {
			if (
				checkCoreRules &&
				(ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
				!ts.isConstTypeReference(node.type)
			) {
				if (checkCasts && !isNestedTypeAssertion(ts, node)) {
					const enclosing = enclosingFunctionNames(ts, node);
					if (!isAllowlistedCast(file, enclosing, config.castAllowlist)) {
						const location =
							enclosing.length > 0
								? `in \`${enclosing[0]}\``
								: "at module scope";
						const detail = `Type assertion ${location} is not in castAllowlist`;
						report("no-unlisted-cast", node, detail);
					}
				}

				if (hasCapabilities || checkBrands) {
					const targetType = checker.getTypeFromTypeNode(node.type);
					if (hasCapabilities) {
						checkCapabilityTypes(node, [targetType], file, "type assertion");
					}

					if (checkBrands) {
						const brands = new Set<string>();
						collectBrandsFromType(checker, targetType, declaredBrands, brands);
						collectBrandsFromTypeNode(ts, node.type, declaredBrands, brands);
						for (const brand of brands) {
							reportBrandIfUnowned(node, brand, file, "type assertion");
						}
					}
				}
			}

			if (
				checkCoreRules &&
				hasCapabilities &&
				ts.isObjectLiteralExpression(node)
			) {
				const literalType = checker.getTypeAtLocation(node);
				const contextualType = checker.getContextualType(node);
				checkCapabilityTypes(
					node,
					[literalType, contextualType],
					file,
					"object literal",
				);
			}

			if (checkCoreRules && ts.isCallExpression(node)) {
				if (hasCapabilities) {
					const calleeText = node.expression.getText(source);
					if (CLONE_OR_ASSIGN_CALLEES.has(calleeText)) {
						const callType = checker.getTypeAtLocation(node);
						const isUntypedReturn =
							(callType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !==
							0;
						const types: (TS.Type | undefined)[] = [
							callType,
							checker.getContextualType(node),
							...(isUntypedReturn
								? node.arguments.map((arg) => checker.getTypeAtLocation(arg))
								: []),
						];
						checkCapabilityTypes(node, types, file, calleeText);
					}
				}

				if (checkBrands) {
					const isBrandMethod =
						ts.isPropertyAccessExpression(node.expression) &&
						node.expression.name.text === "brand";
					if (isBrandMethod) {
						const brand = stringLiteralFromTypeNode(
							ts,
							node.typeArguments?.[0],
						);
						if (brand && declaredBrands.has(brand)) {
							reportBrandIfUnowned(node, brand, file, `.brand<'${brand}'>()`);
						}
					}

					const minter = programHasIdMinters
						? idMinterName(ts, checker, node)
						: undefined;
					if (minter) {
						const brands = new Set<string>();
						if (declaredBrands.has("Id")) brands.add("Id");

						const typeArgBrand = stringLiteralFromTypeNode(
							ts,
							node.typeArguments?.[0],
						);
						if (typeArgBrand && declaredBrands.has(typeArgBrand)) {
							brands.add(typeArgBrand);
						}

						const firstArg = node.arguments[0];
						if (
							ID_FIRST_ARG_MINTERS.has(minter) &&
							firstArg &&
							ts.isStringLiteral(firstArg) &&
							declaredBrands.has(firstArg.text)
						) {
							brands.add(firstArg.text);
						}

						collectBrandsFromType(
							checker,
							checker.getTypeAtLocation(node),
							declaredBrands,
							brands,
						);

						for (const brand of brands) {
							reportBrandIfUnowned(node, brand, file, `${minter}()`);
						}
					}
				}
			}

			if (checkFileSwitches && ts.isSwitchStatement(node)) {
				checkDefaultSwitch(ts, checker, node, report);
			}

			ts.forEachChild(node, visit);
		};

		visit(source);
	}

	return violations;
}

function normalizeCastAllowlist(
	entries: readonly CastAllowlistEntry[] | undefined,
): NormalizedAllowlistEntry[] {
	return (entries ?? []).map((entry) => ({
		file: normalizeRepoPath(entry.file),
		function: entry.function,
	}));
}

function normalizeBrandOwners(
	owners: Readonly<Record<string, readonly string[]>> | undefined,
): Map<string, readonly string[]> {
	const map = new Map<string, readonly string[]>();
	if (!owners) return map;
	for (const [brand, files] of Object.entries(owners)) {
		map.set(brand, files.map(normalizeRepoPath));
	}
	return map;
}

function compareViolations(a: EngineViolation, b: EngineViolation): number {
	return (
		a.file.localeCompare(b.file) ||
		a.line - b.line ||
		a.rule.localeCompare(b.rule) ||
		a.detail.localeCompare(b.detail)
	);
}

/** Scans engine sources for the 4 AST rules Biome cannot express. */
export async function scanEngineSources(
	root: string,
	config: EngineScanConfig,
): Promise<EngineViolation[]> {
	const rootDir = resolveRoot(root);
	const ts = await loadTypescript(rootDir);

	const enabledRules = new Set<EngineAstRuleId>(
		config.rules ?? ALL_ENGINE_RULES,
	);
	if (enabledRules.size === 0) return [];

	const noDefaultSwitchPaths = config.noDefaultSwitchPaths ?? config.paths;
	const allPaths = [...new Set([...config.paths, ...noDefaultSwitchPaths])];
	const sourceFiles = collectSourceFiles(rootDir, allPaths);
	if (sourceFiles.length === 0) return [];

	const groups = new Map<string, string[]>();
	for (const file of sourceFiles) {
		const tsconfig = nearestTsconfig(rootDir, file) ?? "";
		const existing = groups.get(tsconfig);
		if (existing) existing.push(file);
		else groups.set(tsconfig, [file]);
	}

	const normalizedConfig = {
		paths: config.paths,
		noDefaultSwitchPaths,
		enabledRules,
		castAllowlist: normalizeCastAllowlist(config.castAllowlist),
		brandOwners: normalizeBrandOwners(config.brandOwners),
	};

	const optionsCache = new Map<string, TS.CompilerOptions>();
	const violations: EngineViolation[] = [];
	const castsOnly =
		enabledRules.size === 1 && enabledRules.has("no-unlisted-cast");

	for (const [tsconfig, rootNames] of groups) {
		const configured = compilerOptionsFor(ts, tsconfig, optionsCache);
		// Casts depend only on syntax and their enclosing functions. Keep the
		// project's parser settings without loading dependencies or ambient types.
		const options = castsOnly
			? {
					...configured,
					noResolve: true,
					noLib: true,
					lib: undefined,
					types: [],
				}
			: configured;
		const program = ts.createProgram({ rootNames, options });
		violations.push(
			...scanProgram(ts, program, rootNames, rootDir, normalizedConfig),
		);
	}

	return violations.sort(compareViolations);
}
