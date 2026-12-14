import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { useTempDirs } from "../core/test-env.testing";
import { scanEngineSources, verifyEngineFixtures } from "./index";

function writeFiles(root: string, files: Record<string, string>): void {
	for (const [relPath, content] of Object.entries(files)) {
		const fullPath = join(root, relPath);
		mkdirSync(dirname(fullPath), { recursive: true });
		writeFileSync(fullPath, content);
	}
}

const BRAND_STUB = `
declare const $brand: unique symbol;
export type Branded<T, B extends string> = T & { readonly [$brand]: Record<B, true> };
export type GenericId<T extends string> = Branded<string, T>;
export type Id<T extends string> = GenericId<T>;

export interface FakeZodString {
	brand<B extends string>(): FakeZodSchema<Branded<string, B>>;
}
export interface FakeZodSchema<T> {
	readonly _output: T;
	readonly _zod: true;
}
export declare const z: {
	string(): FakeZodString;
};
export declare function createIdHelpers<T extends string>(): {
	asId: <K extends T>(value: string) => GenericId<K>;
	zId: <K extends T>(name: K) => FakeZodSchema<GenericId<K>>;
	parseId: <K extends T>(name: K, value: unknown) => GenericId<K>;
	safeParseId: <K extends T>(name: K, value: unknown) => { ok: true; data: GenericId<K> } | { ok: false };
};
export declare function createZId<T extends string>(typeName: T): FakeZodSchema<GenericId<T>>;
export declare function asId<T extends string>(value: string): Id<T>;
`;

describe("scanEngineSources and verifyEngineFixtures", () => {
	const tempDir = useTempDirs();

	it("passes fixture self-verification across all 4 rules (positive and negative cases)", async () => {
		const root = tempDir("buncargo-engine-fixtures-");
		writeFiles(root, {
			"tsconfig.json": JSON.stringify({
				compilerOptions: {
					target: "ESNext",
					module: "ESNext",
					moduleResolution: "bundler",
					lib: ["ESNext", "DOM"],
					strict: true,
					noEmit: true,
				},
			}),
			"stubs/brand-helpers.ts": BRAND_STUB,

			// 1. no-unlisted-cast
			"fixtures/casts/fail.ts": `
export const fromUnknown = (value: unknown) => value as string; // expect: no-unlisted-cast
export const doubleCast = (value: string) => value as unknown as number; // expect: no-unlisted-cast
export const angleBracket = (value: unknown) => <string>value; // expect: no-unlisted-cast
export const widening = "a" as string; // expect: no-unlisted-cast
`,
			"fixtures/casts/pass.ts": `
import { z as zod } from "../../stubs/brand-helpers";

export const kinds = ["text", "money"] as const;
export const angleConst = <const>["a", "b"];
export const settings = { separator: "," } satisfies Record<string, string>;
export const annotated: string = "a";
export const schema = zod.string();
`,
			"fixtures/casts/allowlisted.ts": `
export function allowedFn(input: unknown) {
	const direct = input as string;
	const closure = () => input as boolean;
	return { direct, closure };
}

export const allowedArrow = (input: unknown) => input as number;

export class Holder {
	allowedMethod(input: unknown) {
		return input as string;
	}
	otherMethod(input: unknown) {
		return input as string; // expect: no-unlisted-cast
	}
}

export function notAllowlisted(input: unknown) {
	return input as string; // expect: no-unlisted-cast
}
`,
			"fixtures/casts/file-allowlisted.ts": `
export const topLevel = ("x" as unknown) as number;
export function anyFn(input: unknown) {
	return input as string;
}
`,

			// 2. no-default-switch
			"fixtures/switches/fail.ts": `
type Kind = "text" | "money" | "boolean";
enum Status {
	Draft,
	Sealed,
	Approved,
}

export function label(kind: Kind) {
	switch (kind) {
		case "text":
			return "Text";
		default: // expect: no-default-switch
			return "Other";
	}
}

export function status(value: Status) {
	switch (value) {
		case Status.Draft:
			return "draft";
		default: // expect: no-default-switch
			return "done";
	}
}

export function byDiscriminant(cell: { kind: "a" } | { kind: "b" }) {
	switch (cell.kind) {
		case "a":
			return 1;
		default: // expect: no-default-switch
			return 2;
	}
}

export function flag(on: boolean) {
	switch (on) {
		case true:
			return "on";
		default: // expect: no-default-switch
			return "off";
	}
}

export function nullable(kind: "a" | "b" | null) {
	switch (kind) {
		case "a":
			return 1;
		case "b":
			return 2;
		default: // expect: no-default-switch
			return 0;
	}
}
`,
			"fixtures/switches/pass.ts": `
type Kind = "text" | "money";

export function exhaustiveWithDefault(kind: Kind): string {
	switch (kind) {
		case "text":
			return "Text";
		case "money":
			return "Money";
		default: {
			const unexpected: never = kind;
			throw new Error(\`Unknown kind \${String(unexpected)}\`);
		}
	}
}

export function openString(token: string) {
	switch (token) {
		case "#empty":
			return "";
		case "#null":
			return null;
		default:
			return token;
	}
}

export function noDefault(kind: Kind) {
	switch (kind) {
		case "text":
			return 1;
		case "money":
			return 2;
	}
}
`,

			// 3. capability-owner
			"fixtures/capabilities/capabilities.ts": `
export declare const acquired: unique symbol;
export declare const reconciled: unique symbol;
declare const untagged: unique symbol;

/** @capabilityOwner fixtures/capabilities/lease.ts */
export type AcquiredLease = {
	readonly [acquired]: true;
	readonly token: string;
};

/** @capabilityOwner fixtures/capabilities/reconcile.ts */
export type ReconciledLease = AcquiredLease & { readonly [reconciled]: true };

/** @capabilityOwner fixtures/capabilities/lease.ts */
export interface PlainSeal {
	readonly sealId: string;
}

export type Untagged = { readonly [untagged]: true }; // expect: capability-owner

export type LeaseSummary = { readonly token: string };
`,
			"fixtures/capabilities/lease.ts": `
import {
	type AcquiredLease,
	acquired,
	type PlainSeal,
	type ReconciledLease,
	reconciled,
} from "./capabilities";

export const acquire = (token: string): AcquiredLease => ({
	[acquired]: true,
	token,
});

export const seal = (sealId: string): PlainSeal => ({ sealId });

export function skipReconcile(lease: AcquiredLease): ReconciledLease {
	const rebuilt = { ...lease, [reconciled]: true as const }; // expect: capability-owner
	return rebuilt;
}

export const copy = (lease: AcquiredLease | null) => structuredClone(lease);
export const assignCopy = (lease: AcquiredLease) => Object.assign({}, lease);
`,
			"fixtures/capabilities/reconcile.ts": `
import {
	type AcquiredLease,
	type ReconciledLease,
	reconciled,
} from "./capabilities";

export const reconcile = (lease: AcquiredLease): ReconciledLease => ({
	...lease,
	[reconciled]: true,
});

export const forge = (lease: AcquiredLease): AcquiredLease => ({ ...lease }); // expect: capability-owner
`,
			"fixtures/capabilities/fail.ts": `
import {
	type AcquiredLease,
	acquired,
	type PlainSeal,
} from "./capabilities";

export const spread = (lease: AcquiredLease): AcquiredLease => ({ ...lease }); // expect: capability-owner
export const fieldByField: AcquiredLease = { [acquired]: true, token: "t" }; // expect: capability-owner
export const assigned = (lease: AcquiredLease) => Object.assign({}, lease); // expect: capability-owner
export const cloned = (lease: AcquiredLease) => structuredClone(lease); // expect: capability-owner
export const asserted = { token: "t" } as unknown as AcquiredLease; // expect: no-unlisted-cast, capability-owner
export const nullable = (lease: AcquiredLease | null) => structuredClone(lease); // expect: capability-owner
export const optional = (lease?: AcquiredLease) => structuredClone(lease); // expect: capability-owner
export const plainObj: PlainSeal = { sealId: "s" }; // expect: capability-owner
export const plainCast = { sealId: "s" } as PlainSeal; // expect: no-unlisted-cast, capability-owner
`,
			"fixtures/capabilities/pass.ts": `
import type { AcquiredLease, LeaseSummary } from "./capabilities";

export const tokenOf = (lease: AcquiredLease): LeaseSummary => ({
	token: lease.token,
});
export const holder = (lease: AcquiredLease) => ({ lease });
export const copySummary = (summary: LeaseSummary | null) =>
	structuredClone(summary);
`,

			// 4. brand-owner
			"fixtures/brands/owner.ts": `
import {
	asId,
	createIdHelpers,
	createZId,
	z,
} from "../../stubs/brand-helpers";

export const safeHtml = z.string().brand<"SafeHtml">();
const { asId: helperAsId, zId, parseId, safeParseId } = createIdHelpers<"Run">();
export const runId = helperAsId<"Run">("run_1");
export const runSchema = zId("Run");
export const parsed = parseId("Run", "run_1");
export const safeParsed = safeParseId("Run", "run_1");
export const factorySchema = createZId("Run");
export const directId = asId<"OrderId">("ord_1");
`,
			"fixtures/brands/fail.ts": `
import {
	asId as standaloneAsId,
	createIdHelpers,
	createZId,
	createZId as makeIdSchema,
	type GenericId,
	type Id,
	z,
} from "../../stubs/brand-helpers";
import type { safeHtml } from "./owner";

type SafeHtml = (typeof safeHtml)["_output"];
const { asId, zId, parseId, safeParseId } = createIdHelpers<"Run">();

export const html = z.string().brand<"SafeHtml">(); // expect: brand-owner
export const hash = z.string().brand<"PlanHash">(); // expect: brand-owner
export const id = asId<"Run">("run_1"); // expect: brand-owner
export const idSchema = zId("Run"); // expect: brand-owner
export const parsed = parseId("Run", "run_1"); // expect: brand-owner
export const safeParsed = safeParseId("Run", "run_1"); // expect: brand-owner
export const assertedHtml = "<b>" as SafeHtml; // expect: no-unlisted-cast, brand-owner
export const assertedId = "run_1" as GenericId<"Run">; // expect: no-unlisted-cast, brand-owner
export const assertedOrder = "ord_1" as Id<"OrderId">; // expect: no-unlisted-cast, brand-owner
export const orderIdCall = standaloneAsId<"OrderId">("ord_1"); // expect: brand-owner

const { asId: mintId, zId: runSchema } = createIdHelpers<"Run">();
export const renamed = mintId<"Run">("run_2"); // expect: brand-owner
export const renamedSchema = runSchema("Run"); // expect: brand-owner
export const created = createZId("Run"); // expect: brand-owner
export const createdRenamed = makeIdSchema("Run"); // expect: brand-owner
`,
			"fixtures/brands/pass.ts": `
import { z } from "../../stubs/brand-helpers";

export const sku = z.string().brand<"Sku">();
`,
		});

		const mismatches = await verifyEngineFixtures(root, "fixtures", {
			castAllowlist: [
				{
					file: "fixtures/casts/allowlisted.ts",
					function: "allowedFn",
					reason: "bridge cast",
				},
				{
					file: "fixtures/casts/allowlisted.ts",
					function: "allowedArrow",
					reason: "arrow cast",
				},
				{
					file: "fixtures/casts/allowlisted.ts",
					function: "allowedMethod",
					reason: "method cast",
				},
				{
					file: "fixtures/casts/file-allowlisted.ts",
					reason: "whole file allowlisted",
				},
			],
			brandOwners: {
				SafeHtml: ["fixtures/brands/owner.ts"],
				PlanHash: [],
				Id: ["fixtures/brands/owner.ts"],
				OrderId: ["fixtures/brands/owner.ts"],
			},
		});

		expect(mismatches).toEqual([]);
	});

	it("reports both missing expected violations and unexpected violations in verifyEngineFixtures", async () => {
		const root = tempDir("buncargo-fixture-mismatch-");
		writeFiles(root, {
			"fixtures/mismatch.ts": `
export const cleanLine = "ok"; // expect: no-unlisted-cast
export const unannotatedCast = ("a" as unknown) as number;
`,
		});

		const mismatches = await verifyEngineFixtures(root, "fixtures", {});

		expect(mismatches).toEqual([
			"expected violation did not fire: fixtures/mismatch.ts:2 no-unlisted-cast",
			"unexpected violation: fixtures/mismatch.ts:3 no-unlisted-cast",
		]);
	});

	it("reports a mismatch when the fixture directory has no source files", async () => {
		const root = tempDir("buncargo-empty-fixtures-");

		const mismatches = await verifyEngineFixtures(root, "does-not-exist", {});
		expect(mismatches).toEqual([
			"No fixture source files found in does-not-exist",
		]);
	});

	it("scopes no-default-switch to noDefaultSwitchPaths and respects rules filtering", async () => {
		const root = tempDir("buncargo-scan-scope-");
		const switchSource = `
type Mode = "a" | "b";
export function pick(mode: Mode) {
	switch (mode) {
		case "a":
			return 1;
		default:
			return 2;
	}
}
export const badCast = "x" as unknown as number;
`;
		writeFiles(root, {
			"src/core/switch.ts": switchSource,
			"src/adapters/switch.ts": switchSource,
		});

		const scoped = await scanEngineSources(root, {
			paths: ["src/core", "src/adapters"],
			noDefaultSwitchPaths: ["src/core"],
		});
		expect(scoped.map((v) => `${v.file}:${v.rule}`)).toEqual([
			"src/adapters/switch.ts:no-unlisted-cast",
			"src/core/switch.ts:no-default-switch",
			"src/core/switch.ts:no-unlisted-cast",
		]);

		const castOnly = await scanEngineSources(root, {
			paths: ["src/core", "src/adapters"],
			rules: ["no-unlisted-cast"],
		});
		expect(castOnly.map((v) => `${v.file}:${v.rule}`)).toEqual([
			"src/adapters/switch.ts:no-unlisted-cast",
			"src/core/switch.ts:no-unlisted-cast",
		]);

		const noSwitchPaths = await scanEngineSources(root, {
			paths: ["src/core"],
			noDefaultSwitchPaths: [],
		});
		expect(noSwitchPaths.map((v) => v.rule)).toEqual(["no-unlisted-cast"]);
	});

	it("checks casts in TSX without loading imports, libraries or ambient types", async () => {
		const root = tempDir("buncargo-syntax-casts-");
		const compiler = Bun.resolveSync("typescript", import.meta.dir);
		writeFiles(root, {
			"tsconfig.json": JSON.stringify({
				compilerOptions: { jsx: "preserve", lib: ["DOM"], types: ["ambient"] },
			}),
			// Observe the real compiler through the checkout's optional peer.
			"node_modules/typescript/index.js": `
const ts = require(${JSON.stringify(compiler)});
module.exports = {
	...ts,
	createProgram(args) {
		const program = ts.createProgram(args);
		const extra = program.getSourceFiles().find(file => !args.rootNames.includes(file.fileName));
		if (extra) throw new Error("Unnecessary source loaded: " + extra.fileName);
		return program;
	},
};`,
			"node_modules/@types/ambient/index.d.ts": "type Label = string;",
			"shared.ts": "export type Name = Label;",
			"src/card.tsx": [
				'/// <reference lib="dom" />',
				'import type { Name } from "../shared";',
				"const decode = (x: unknown) => x as Name;",
				"const Card = (x: unknown) => <span>{(x as unknown) as Name}</span>;",
			].join("\n"),
		});

		const violations = await scanEngineSources(root, {
			paths: ["src"],
			rules: ["no-unlisted-cast"],
			castAllowlist: [
				{ file: "src/card.tsx", function: "decode", reason: "boundary" },
			],
		});
		expect(violations).toEqual([
			{
				file: "src/card.tsx",
				line: 4,
				rule: "no-unlisted-cast",
				detail: "Type assertion in `Card` is not in castAllowlist",
			},
		]);
	});

	it("detects per-brand ID minting without declaring the broad Id owner", async () => {
		const root = tempDir("buncargo-per-brand-id-");
		writeFiles(root, {
			"stubs/brand-helpers.ts": BRAND_STUB,
			"src/orders/ids.ts": `
import { createIdHelpers } from "../../stubs/brand-helpers";
const { asId, zId } = createIdHelpers<"OrderId">();
export const makeOrderId = (raw: string) => asId(raw);
export const orderIdSchema = zId("OrderId");
`,
			"src/orders/caller.ts": `
import { createIdHelpers } from "../../stubs/brand-helpers";
const { asId, zId } = createIdHelpers<"OrderId" | "OtherId">();
export const badInferred = asId("ord_1");
export const badExplicit = asId<"OrderId">("ord_2");
export const badSchema = zId("OrderId");
export const allowedOther = asId<"OtherId">("oth_1");
`,
		});

		const violations = await scanEngineSources(root, {
			paths: ["src/orders"],
			brandOwners: {
				OrderId: ["src/orders/ids.ts"],
			},
		});

		expect(violations.map((v) => `${v.file}:${v.line} ${v.rule}`)).toEqual([
			"src/orders/caller.ts:4 brand-owner",
			"src/orders/caller.ts:5 brand-owner",
			"src/orders/caller.ts:6 brand-owner",
		]);
	});

	it("enforces brand-owner and capability-owner even inside castAllowlist functions", async () => {
		const root = tempDir("buncargo-allowlist-still-checks-owners-");
		writeFiles(root, {
			"stubs/brand-helpers.ts": BRAND_STUB,
			"src/cap.ts": `
declare const tokenBrand: unique symbol;
/** @capabilityOwner src/owner.ts */
export type SecretCap = { readonly [tokenBrand]: true };
`,
			"src/forger.ts": `
import type { Id } from "../stubs/brand-helpers";
import type { SecretCap } from "./cap";

export function bridge(raw: unknown) {
	const cap = raw as SecretCap;
	const id = raw as Id<"OrderId">;
	return { cap, id };
}
`,
		});

		const violations = await scanEngineSources(root, {
			paths: ["src"],
			castAllowlist: [
				{ file: "src/forger.ts", function: "bridge", reason: "test bridge" },
			],
			brandOwners: {
				OrderId: ["src/owner.ts"],
			},
		});

		expect(violations.map((v) => `${v.file}:${v.line} ${v.rule}`)).toEqual([
			"src/forger.ts:6 capability-owner",
			"src/forger.ts:7 brand-owner",
		]);
	});

	it("catches structuredClone capability forging even when tsconfig omits DOM lib", async () => {
		const root = tempDir("buncargo-no-dom-clone-");
		writeFiles(root, {
			"tsconfig.json": JSON.stringify({
				compilerOptions: {
					target: "ES2022",
					lib: ["ES2022"],
					module: "ESNext",
					moduleResolution: "bundler",
					strict: true,
					noEmit: true,
				},
			}),
			"src/cap.ts": `
declare const sym: unique symbol;
/** @capabilityOwner src/owner.ts */
export type TokenCap = { readonly [sym]: true };
`,
			"src/forger.ts": `
import type { TokenCap } from "./cap";
export const cloned = (cap: TokenCap) => structuredClone(cap);
`,
		});

		const violations = await scanEngineSources(root, { paths: ["src"] });
		expect(violations.map((v) => `${v.file}:${v.line} ${v.rule}`)).toEqual([
			"src/forger.ts:3 capability-owner",
		]);
	});

	it("detects renamed ID minters even when backed by runtime arrow implementations", async () => {
		const root = tempDir("buncargo-runtime-id-minter-");
		writeFiles(root, {
			"stubs/ids.ts": `
declare const $brand: unique symbol;
export type Id<T extends string> = string & { readonly [$brand]: Record<T, true> };
export function createIdHelpers<T extends string>() {
	return {
		asId: <K extends T>(value: string): Id<K> => value as unknown as Id<K>,
	};
}
`,
			"src/caller.ts": `
import { createIdHelpers } from "../stubs/ids";
const { asId: mintOrderId } = createIdHelpers<"OrderId">();
export const forged = mintOrderId("ord_1");
`,
		});

		const violations = await scanEngineSources(root, {
			paths: ["src"],
			brandOwners: {
				OrderId: ["src/ids.ts"],
			},
		});
		expect(violations.map((v) => `${v.file}:${v.line} ${v.rule}`)).toEqual([
			"src/caller.ts:4 brand-owner",
		]);
	});

	it("propagates the classic compiler API error from scanEngineSources and verifyEngineFixtures", async () => {
		const root = tempDir("buncargo-scan-ts7-");
		writeFiles(root, {
			"src/a.ts": "export const x = 1;\n",
			"node_modules/typescript/package.json": JSON.stringify({
				name: "typescript",
				version: "7.0.2",
				main: "index.cjs",
			}),
			"node_modules/typescript/index.cjs":
				'module.exports = { version: "7.0.2" };\n',
		});

		await expect(scanEngineSources(root, { paths: ["src"] })).rejects.toThrow(
			/classic TypeScript 5\/6 compiler API/,
		);
		await expect(verifyEngineFixtures(root, "src", {})).rejects.toThrow(
			/classic TypeScript 5\/6 compiler API/,
		);
	});
});
