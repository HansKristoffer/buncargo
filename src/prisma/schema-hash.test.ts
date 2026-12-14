import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTempDirs } from "../core/test-env.testing";
import { prismaSchemaHash } from "./schema-hash";

const tempDir = useTempDirs();

describe("prismaSchemaHash", () => {
	it("hashes only the configured schema file when present", () => {
		const dir = tempDir("buncargo-prisma-hash-");
		mkdirSync(join(dir, "prisma"), { recursive: true });
		mkdirSync(join(dir, ".next"), { recursive: true });
		writeFileSync(join(dir, "prisma/schema.prisma"), "model User {}\n");
		const before = prismaSchemaHash(dir, "prisma/schema.prisma");
		expect(before).toBeDefined();

		// Unrelated `.prisma` files outside the configured schema file do not change the hash.
		writeFileSync(join(dir, ".next/copied.prisma"), "model Noise {}\n");
		expect(prismaSchemaHash(dir, "prisma/schema.prisma")).toBe(before);

		writeFileSync(join(dir, "prisma/schema.prisma"), "model Account {}\n");
		expect(prismaSchemaHash(dir, "prisma/schema.prisma")).not.toBe(before);
	});

	it("hashes all .prisma files when schema points to a directory", () => {
		const dir = tempDir("buncargo-prisma-dir-");
		mkdirSync(join(dir, "prisma/schema"), { recursive: true });
		writeFileSync(join(dir, "prisma/schema/a.prisma"), "model A {}\n");
		writeFileSync(join(dir, "prisma/schema/b.prisma"), "model B {}\n");
		const first = prismaSchemaHash(dir, "prisma/schema");
		expect(first).toBeDefined();

		writeFileSync(join(dir, "prisma/schema/b.prisma"), "model B2 {}\n");
		expect(prismaSchemaHash(dir, "prisma/schema")).not.toBe(first);
	});

	it("falls back to walking cwd while skipping build and migrations directories", () => {
		const dir = tempDir("buncargo-prisma-fallback-");
		mkdirSync(join(dir, "custom"), { recursive: true });
		mkdirSync(join(dir, "dist"), { recursive: true });
		mkdirSync(join(dir, "prisma/migrations/001"), { recursive: true });
		writeFileSync(join(dir, "custom/app.prisma"), "model App {}\n");
		const first = prismaSchemaHash(dir, "prisma/schema.prisma");
		expect(first).toBeDefined();

		writeFileSync(join(dir, "dist/app.prisma"), "model Ignored {}\n");
		writeFileSync(
			join(dir, "prisma/migrations/001/tmp.prisma"),
			"model Ignored {}\n",
		);
		expect(prismaSchemaHash(dir, "prisma/schema.prisma")).toBe(first);
	});
});
