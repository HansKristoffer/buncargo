import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTempDirs } from "../core/test-env.testing";
import { computeFunctionsBuildFingerprint } from "./functions-build";

const tempDir = useTempDirs();

describe("computeFunctionsBuildFingerprint", () => {
	it("prunes ignored directories and detects immediate content edits", () => {
		const root = tempDir("buncargo-fn-fp-");
		mkdirSync(join(root, "src"), { recursive: true });
		mkdirSync(join(root, "lib/nested"), { recursive: true });
		mkdirSync(join(root, "src/__tests__"), { recursive: true });
		writeFileSync(join(root, "src/index.ts"), "export const v = 1;\n");
		writeFileSync(join(root, "lib/nested/out.js"), "built\n");
		writeFileSync(join(root, "src/__tests__/a.test.ts"), "test\n");

		const input = {
			build: {
				command: "bun run build",
				watch: {
					paths: ["src", "lib"],
					ignore: ["lib/**", "**/__tests__/**"],
				},
			},
			watchDir: root,
			outputDir: join(root, "dist"),
		};

		const first = computeFunctionsBuildFingerprint(input);
		expect(first).toBeDefined();

		// Changes inside ignored directories do not alter the fingerprint.
		writeFileSync(join(root, "lib/nested/out.js"), "rebuilt\n");
		writeFileSync(join(root, "src/__tests__/a.test.ts"), "changed\n");
		expect(computeFunctionsBuildFingerprint(input)).toBe(first);

		// Same-size immediate edit still invalidates the fingerprint.
		writeFileSync(join(root, "src/index.ts"), "export const v = 2;\n");
		expect(computeFunctionsBuildFingerprint(input)).not.toBe(first);
	});

	it("reads a path declared inside node_modules, but no node_modules below one", () => {
		const root = tempDir("buncargo-fn-fp-");
		const client = join(root, "node_modules/client");
		mkdirSync(join(client, "node_modules/dep"), { recursive: true });
		const fingerprint = () =>
			computeFunctionsBuildFingerprint({
				build: { command: "build", watch: { paths: ["node_modules/client"] } },
				watchDir: root,
				outputDir: join(root, "dist"),
			});

		const first = fingerprint();
		expect(first).toBeDefined();
		writeFileSync(join(client, "node_modules/dep/index.js"), "installed\n");
		expect(fingerprint()).toBe(first);
		writeFileSync(join(client, "index.js"), "generated\n");
		expect(fingerprint()).not.toBe(first);
	});
});
