import { describe, expect, it } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTempDirs } from "../core/test-env.testing";
import { resolveProjectTsc } from "./project-tsc";

const tempDir = useTempDirs();

/** A checkout outside this repository, so no ancestor has a TypeScript. */
function makeCheckout(workspaces: string[]): string {
	const root = tempDir("project-tsc-test-");
	writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces }));
	return root;
}

function writeCompiler(dir: string): string {
	mkdirSync(join(dir, "bin"), { recursive: true });
	writeFileSync(join(dir, "bin", "tsc"), "");
	return join(dir, "bin", "tsc");
}

describe("resolveProjectTsc", () => {
	it("finds a workspace's TypeScript linked in by the isolated linker", async () => {
		const root = makeCheckout(["apps/*"]);
		const store = join(root, "node_modules/.bun/typescript@5/node_modules");
		writeCompiler(join(store, "typescript"));
		mkdirSync(join(root, "apps/web/node_modules"), { recursive: true });
		symlinkSync(
			join(store, "typescript"),
			join(root, "apps/web/node_modules/typescript"),
		);

		expect(await resolveProjectTsc(root)).toBe(
			join(root, "apps/web/node_modules/typescript/bin/tsc"),
		);
	});

	it("skips a workspace the patterns exclude", async () => {
		const root = makeCheckout(["apps/*", "!apps/legacy"]);
		mkdirSync(join(root, "apps/web"), { recursive: true });
		writeCompiler(join(root, "apps/legacy/node_modules/typescript"));

		await expect(resolveProjectTsc(root)).rejects.toThrow(
			"No project TypeScript compiler found",
		);
	});
});
