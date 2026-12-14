import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { useTempDirs } from "../core/test-env.testing";
import { inspectImportGraph } from "./index";

function writeFiles(root: string, files: Record<string, string>): void {
	for (const [relPath, content] of Object.entries(files)) {
		const fullPath = join(root, relPath);
		mkdirSync(dirname(fullPath), { recursive: true });
		writeFileSync(fullPath, content);
	}
}

describe("inspectImportGraph", () => {
	const tempDir = useTempDirs();

	it("captures static imports, import type, re-exports, dynamic imports, externals, and outside files", async () => {
		const workspace = tempDir("buncargo-import-graph-");
		const pkgRoot = join(workspace, "packages", "engine");

		writeFiles(workspace, {
			"packages/outside-pkg/secret.ts": `import { deep } from "./secret-deep";\nexport const secret = deep;\n`,
			"packages/outside-pkg/secret-deep.ts": `import { ignored } from "should-not-enter";\nexport const deep = ignored;\n`,
			"packages/outside-pkg/types.ts": `export type OutsideType = { readonly ok: boolean };\n`,
			"packages/outside-pkg/lazy.ts": `export const lazy = () => "loaded";\n`,
			"packages/engine/tsconfig.json": JSON.stringify({
				compilerOptions: {
					target: "ESNext",
					module: "ESNext",
					moduleResolution: "bundler",
					strict: true,
					noEmit: true,
					paths: {
						"@outside/*": ["../outside-pkg/*"],
					},
				},
			}),
			"packages/engine/node_modules/fake-lib/package.json": JSON.stringify({
				name: "fake-lib",
				types: "index.d.ts",
			}),
			"packages/engine/node_modules/fake-lib/index.d.ts":
				"export declare const fake: string;\n",
			"packages/engine/src/index.ts": `
import { helper } from "./helper";
import type { Contract } from "./types";
import { fake } from "fake-lib";
export { reexported } from "./reexport";
export * from "./star";
export type { StarType } from "./star-type";
export async function loadDynamic() {
	const dyn = await import("./dynamic");
	const outDyn = await import("../../outside-pkg/lazy");
	return [helper, fake, dyn, outDyn] as const;
}
export type EntryContract = Contract;
`,
			"packages/engine/src/helper.ts": `
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { z } from "zod/v4";
import { thing } from "@acme/sdk/client";
import { secret } from "../../outside-pkg/secret";
import { cycleBack } from "./cycle";
export const helper = { readFileSync, readFile, z, thing, secret, cycleBack };
`,
			"packages/engine/src/cycle.ts": `
import type { EntryContract } from "./index";
export type CycleRef = EntryContract;
export const cycleBack = 1;
`,
			"packages/engine/src/types.ts": `
import type { OutsideType } from "@outside/types";
export type InlineType = import("./inline-type").InlinePayload;
export type Contract = { readonly out: OutsideType; readonly inline: InlineType };
`,
			"packages/engine/src/inline-type.ts": `
export type InlinePayload = { readonly id: string };
`,
			"packages/engine/src/reexport.ts": `
import { describe } from "bun:test";
export const reexported = describe;
`,
			"packages/engine/src/star.ts": `
export const starValue = "star";
`,
			"packages/engine/src/star-type.ts": `
export type StarType = { readonly count: number };
`,
			"packages/engine/src/dynamic.ts": `
import { join } from "node:path";
export const dynamicValue = join("a", "b");
`,
		});

		const graph = await inspectImportGraph({
			root: pkgRoot,
			entry: "src/index.ts",
		});

		expect(graph.files).toEqual([
			"src/cycle.ts",
			"src/dynamic.ts",
			"src/helper.ts",
			"src/index.ts",
			"src/inline-type.ts",
			"src/reexport.ts",
			"src/star-type.ts",
			"src/star.ts",
			"src/types.ts",
		]);
		expect(graph.external).toEqual([
			"@acme/sdk",
			"bun:test",
			"fake-lib",
			"node:fs",
			"node:path",
			"zod",
		]);
		expect(graph.outside).toEqual([
			"../outside-pkg/lazy.ts",
			"../outside-pkg/secret.ts",
			"../outside-pkg/types.ts",
		]);
	});

	it("works without a tsconfig.json and honors an explicit tsconfig path", async () => {
		const root = tempDir("buncargo-import-tsconfig-");
		writeFiles(root, {
			"src/index.ts": `import { a } from "./a";\nexport const out = a;\n`,
			"src/a.ts": `export const a = 1;\n`,
			"custom.tsconfig.json": JSON.stringify({
				compilerOptions: {
					module: "ESNext",
					moduleResolution: "bundler",
					paths: {
						"#alias": ["./src/aliased.ts"],
					},
				},
			}),
			"src/aliased-entry.ts": `import { v } from "#alias";\nexport const res = v;\n`,
			"src/aliased.ts": `export const v = "ok";\n`,
		});

		const withoutConfig = await inspectImportGraph({
			root,
			entry: "src/index.ts",
		});
		expect(withoutConfig).toEqual({
			files: ["src/a.ts", "src/index.ts"],
			external: [],
			outside: [],
		});

		const withConfig = await inspectImportGraph({
			root,
			entry: "src/aliased-entry.ts",
			tsconfig: "custom.tsconfig.json",
		});
		expect(withConfig).toEqual({
			files: ["src/aliased-entry.ts", "src/aliased.ts"],
			external: [],
			outside: [],
		});
	});

	it("resolves each import from its own directory and sees new files on the next walk", async () => {
		const root = tempDir("buncargo-import-resolution-");
		writeFiles(root, {
			"entry.ts": 'import "./a"; import "./b";',
			"a/index.ts": 'import "./local"; import "./optional";',
			"a/local.ts": 'import "one";',
			"b/index.ts": 'import "./local"; import "./optional";',
			"b/local.ts": 'import "two";',
		});
		const options = { root, entry: "entry.ts" };
		const before = await inspectImportGraph(options);
		expect(before.files).toEqual([
			"a/index.ts",
			"a/local.ts",
			"b/index.ts",
			"b/local.ts",
			"entry.ts",
		]);
		expect(before.external).toEqual(["one", "two"]);

		writeFiles(root, { "b/optional.ts": 'import "three";' });
		const after = await inspectImportGraph(options);
		expect(after.files).toEqual([...before.files, "b/optional.ts"].sort());
		expect(after.external).toEqual(["one", "three", "two"]);
	});

	it("throws clear errors when the entry or explicit tsconfig is missing", async () => {
		const root = tempDir("buncargo-import-errors-");
		writeFiles(root, { "src/index.ts": "export const x = 1;\n" });

		await expect(
			inspectImportGraph({ root, entry: "src/missing.ts" }),
		).rejects.toThrow(/Import graph entry does not exist/);

		await expect(
			inspectImportGraph({
				root,
				entry: "src/index.ts",
				tsconfig: "missing.tsconfig.json",
			}),
		).rejects.toThrow(/tsconfig not found/);
	});

	it("propagates the classic compiler API error when TS 7 is installed in root", async () => {
		const root = tempDir("buncargo-import-ts7-");
		writeFiles(root, {
			"src/index.ts": "export const x = 1;\n",
			"node_modules/typescript/package.json": JSON.stringify({
				name: "typescript",
				version: "7.0.2",
				main: "index.cjs",
			}),
			"node_modules/typescript/index.cjs":
				'module.exports = { version: "7.0.2" };\n',
		});

		await expect(
			inspectImportGraph({ root, entry: "src/index.ts" }),
		).rejects.toThrow(/classic TypeScript 5\/6 compiler API/);
	});
});
