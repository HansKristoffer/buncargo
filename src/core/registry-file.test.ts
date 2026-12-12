import { describe, expect, it } from "bun:test";
import {
	existsSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
	defineListRegistry,
	readJsonDocumentSync,
	StateFileUnreadableError,
	StateFileVersionError,
	writeJsonDocument,
	writeJsonDocumentSync,
} from "./registry-file";
import { useTempDirs } from "./test-env.testing";

const tempDir = useTempDirs();

interface Entry {
	name: string;
	port: number;
}

function isEntry(value: unknown): value is Entry {
	if (typeof value !== "object" || value === null) return false;
	const entry = value as Partial<Entry>;
	return typeof entry.name === "string" && typeof entry.port === "number";
}

const registry = defineListRegistry<Entry>({
	version: 2,
	key: "entries",
	isEntry,
});

function tempFile(name = "state.json"): string {
	return join(tempDir("buncargo-registry-"), name);
}

describe("readJsonDocumentSync", () => {
	it("returns undefined for a missing file", () => {
		expect(readJsonDocumentSync(tempFile(), (value) => value)).toBeUndefined();
	});

	it("returns undefined for malformed JSON instead of throwing", () => {
		const path = tempFile();
		writeFileSync(path, "{ not json");
		expect(readJsonDocumentSync(path, (value) => value)).toBeUndefined();
	});

	it("returns undefined when the validator rejects the document", () => {
		const path = tempFile();
		writeJsonDocumentSync(path, { offset: "nope" });
		const parsed = readJsonDocumentSync(path, (value) =>
			typeof (value as { offset?: unknown }).offset === "number"
				? (value as { offset: number })
				: undefined,
		);
		expect(parsed).toBeUndefined();
	});

	it("creates parent directories on write", () => {
		const path = join(
			tempDir("buncargo-registry-"),
			"nested",
			"deep",
			"state.json",
		);
		writeJsonDocumentSync(path, { ok: true });
		expect(readJsonDocumentSync(path, (value) => value)).toEqual({ ok: true });
	});
});

describe("defineListRegistry", () => {
	it("validates each original entry once and preserves dropped bytes on update", async () => {
		const path = tempFile();
		const raw = JSON.stringify({
			version: 2,
			entries: [{ name: "api", port: 3000 }, null],
		});
		writeFileSync(path, raw);
		let checked = 0;
		const counted = defineListRegistry({
			key: "entries",
			version: 2,
			isEntry(value): value is Entry {
				checked++;
				return isEntry(value);
			},
		});

		await counted.update(path, (entries) => {
			entries.push({ name: "web", port: 4000 });
			return entries;
		});

		expect(checked).toBe(2);
		expect(await registry.read(path)).toHaveLength(2);
		const backup = readdirSync(dirname(path)).find((name) =>
			name.includes(".recovery-"),
		);
		if (!backup) throw new Error("Missing recovery file");
		expect(readFileSync(join(dirname(path), backup), "utf8")).toBe(raw);
	});

	it("refuses newer schemas on both reads and mutations without changing their bytes", async () => {
		const path = tempFile();
		const raw = JSON.stringify({
			version: 3,
			entries: [{ name: "future", port: 1234 }],
			newField: true,
		});
		writeFileSync(path, raw);
		await expect(registry.read(path)).rejects.toBeInstanceOf(
			StateFileVersionError,
		);
		await expect(registry.write(path, [])).rejects.toBeInstanceOf(
			StateFileVersionError,
		);
		await expect(
			registry.write(path, [{ name: "api", port: 3000 }]),
		).rejects.toBeInstanceOf(StateFileVersionError);
		expect(readFileSync(path, "utf8")).toBe(raw);
	});

	it("preserves corrupt bytes before repairing a registry", async () => {
		const path = tempFile();
		writeFileSync(path, "{broken secret state");
		await registry.write(path, [{ name: "api", port: 3000 }]);
		const backups = readdirSync(dirname(path)).filter((name) =>
			name.includes(".recovery-"),
		);
		expect(backups).toHaveLength(1);
		const backup = join(dirname(path), backups[0] ?? "missing-backup");
		expect(readFileSync(backup, "utf8")).toBe("{broken secret state");
		expect(statSync(backup).mode & 0o777).toBe(0o600);
		expect(await registry.read(path)).toEqual([{ name: "api", port: 3000 }]);
	});

	it("preserves discarded invalid records before an empty-list deletion", async () => {
		const path = tempFile();
		const raw = JSON.stringify({
			version: 2,
			entries: [{ unexpected: "record" }],
		});
		writeFileSync(path, raw);
		await registry.write(path, []);
		const backup = readdirSync(dirname(path)).find((name) =>
			name.includes(".recovery-"),
		);
		expect(backup).toBeDefined();
		expect(
			readFileSync(join(dirname(path), backup ?? "missing-backup"), "utf8"),
		).toBe(raw);
		expect(existsSync(path)).toBe(false);
	});

	it("does not replace unchanged state on repeated writes", async () => {
		const path = tempFile();
		const entries = [{ name: "api", port: 3000 }];
		await registry.write(path, entries);
		const before = statSync(path);
		await registry.write(path, entries);
		expect(statSync(path).ino).toBe(before.ino);
		expect(statSync(path).mtimeMs).toBe(before.mtimeMs);
	});

	it("round-trips entries", async () => {
		const path = tempFile();
		await registry.write(path, [{ name: "api", port: 3000 }]);
		expect(await registry.read(path)).toEqual([{ name: "api", port: 3000 }]);
	});

	it("deletes the file once the last entry is gone", async () => {
		const path = tempFile();
		await registry.write(path, [{ name: "api", port: 3000 }]);
		await registry.write(path, []);
		expect(existsSync(path)).toBe(false);
		expect(await registry.read(path)).toEqual([]);
	});

	it("reads empty on a version mismatch", async () => {
		const path = tempFile();
		writeJsonDocumentSync(path, {
			version: 1,
			entries: [{ name: "api", port: 3000 }],
		});
		expect(await registry.read(path)).toEqual([]);
	});

	it("drops invalid entries but keeps the valid ones", async () => {
		const path = tempFile();
		writeJsonDocumentSync(path, {
			version: 2,
			entries: [{ name: "api", port: 3000 }, { name: "web" }, null, 7],
		});
		expect(await registry.read(path)).toEqual([{ name: "api", port: 3000 }]);
	});

	it("reads empty on corruption", async () => {
		const path = tempFile();
		writeFileSync(path, "]]not json[[");
		expect(await registry.read(path)).toEqual([]);
	});

	describe("strict", () => {
		it("still reads a missing file as empty", async () => {
			expect(await registry.read(tempFile(), { strict: true })).toEqual([]);
		});

		it("refuses to call a corrupt file empty", async () => {
			const path = tempFile();
			writeFileSync(path, "]]not json[[");
			await expect(registry.read(path, { strict: true })).rejects.toThrow(
				"could not be read",
			);
		});

		it("refuses to call a wrong-version file empty", async () => {
			const path = tempFile();
			writeJsonDocumentSync(path, {
				version: 1,
				entries: [{ name: "api", port: 3000 }],
			});
			await expect(registry.read(path, { strict: true })).rejects.toThrow(
				StateFileUnreadableError,
			);
		});

		it("surfaces an unreadable directory rather than an empty list", async () => {
			const dir = tempDir("buncargo-registry-");
			// A directory in place of the file: readFile fails with EISDIR, the
			// stand-in here for the EACCES a root-written state file produces.
			await expect(registry.read(dir, { strict: true })).rejects.toThrow(
				StateFileUnreadableError,
			);
		});
	});
});

describe("private atomic publication", () => {
	it("creates both async and sync state files privately before publication", async () => {
		const asyncPath = tempFile();
		const syncPath = tempFile();
		await writeJsonDocument(asyncPath, { password: "private" });
		writeJsonDocumentSync(syncPath, { password: "private" });
		expect(statSync(asyncPath).mode & 0o777).toBe(0o600);
		expect(statSync(syncPath).mode & 0o777).toBe(0o600);
	});
});
