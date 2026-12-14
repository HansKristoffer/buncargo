import { describe, expect, it } from "bun:test";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTempDirs } from "../core/test-env.testing";
import { loadTypescript } from "./load-typescript";

function writeFakeTypescript(root: string, moduleBody: string): void {
	const pkgDir = join(root, "node_modules", "typescript");
	mkdirSync(pkgDir, { recursive: true });
	writeFileSync(
		join(pkgDir, "package.json"),
		JSON.stringify({ name: "typescript", version: "7.0.2", main: "index.cjs" }),
	);
	writeFileSync(join(pkgDir, "index.cjs"), moduleBody);
}

describe("loadTypescript", () => {
	const tempDir = useTempDirs();

	it("loads classic TypeScript via fallback when the target root has no node_modules", async () => {
		const root = tempDir("buncargo-ts-fallback-");
		const ts = await loadTypescript(root);

		expect(typeof ts.createSourceFile).toBe("function");
		expect(typeof ts.createProgram).toBe("function");
		expect(typeof ts.preProcessFile).toBe("function");
		expect(typeof ts.resolveModuleName).toBe("function");
		expect(typeof ts.createModuleResolutionCache).toBe("function");
	});

	it("throws an actionable error when TypeScript 7 (without classic compiler API) is installed", async () => {
		const root = tempDir("buncargo-ts7-");
		writeFakeTypescript(root, 'module.exports = { version: "7.0.2" };\n');

		await expect(loadTypescript(root)).rejects.toThrow(
			/classic TypeScript 5\/6 compiler API.*typescript@7\.0\.2.*createSourceFile.*preProcessFile.*resolveModuleName/s,
		);
	});

	it("names the specific missing classic APIs on a partial TypeScript stub", async () => {
		const root = tempDir("buncargo-ts-partial-");
		writeFakeTypescript(
			root,
			'module.exports = { version: "7.0.0-preview", createSourceFile() {} };\n',
		);

		let caught: unknown;
		try {
			await loadTypescript(root);
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(Error);
		const message = (caught as Error).message;
		expect(message).toContain("typescript@7.0.0-preview");
		expect(message).not.toContain("createSourceFile");
		expect(message).toContain("preProcessFile");
		expect(message).toContain("resolveModuleName");
		expect(message).toContain("createModuleResolutionCache");
		expect(message).toContain("createProgram");
	});

	it("unwraps default-exported TypeScript 7 shims cleanly", async () => {
		const root = tempDir("buncargo-ts7-default-");
		writeFakeTypescript(
			root,
			'module.exports = { default: { version: "7.1.0" } };\n',
		);

		await expect(loadTypescript(root)).rejects.toThrow(
			/typescript@7\.1\.0.*createSourceFile/,
		);
	});

	it("throws an actionable error when typescript is not installed anywhere", () => {
		const isolated = tempDir("buncargo-ts-missing-");
		mkdirSync(join(isolated, "node_modules"), { recursive: true });
		writeFileSync(
			join(isolated, "package.json"),
			JSON.stringify({ name: "empty-consumer", private: true }),
		);
		const loaderCopy = join(isolated, "load-typescript.ts");
		copyFileSync(join(import.meta.dir, "load-typescript.ts"), loaderCopy);

		const probe = join(isolated, "probe.ts");
		writeFileSync(
			probe,
			`import { loadTypescript } from "./load-typescript.ts";
try {
	await loadTypescript(${JSON.stringify(isolated)});
	console.log("UNEXPECTED_SUCCESS");
} catch (error) {
	console.log(error instanceof Error ? error.message : String(error));
}
`,
		);

		const result = Bun.spawnSync([process.execPath, "--no-install", probe], {
			cwd: isolated,
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(result.exitCode).toBe(0);
		const output = result.stdout.toString();
		expect(output).toContain('optional peer dependency "typescript"');
		expect(output).toContain("typescript@^5.7.0");
	});
});
