import {
	type Dirent,
	readdirSync,
	readFileSync,
	type Stats,
	statSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { isString } from "hanzio";
import { object } from "../core/json-shape";
import {
	readJsonDocumentSync,
	writeJsonDocumentSync,
} from "../core/registry-file";
import { projectStateFilePath } from "../core/state-paths";

/**
 * Whether the Prisma client was generated from the schema on disk.
 *
 * buncargo records the schema's hash each time it runs `prisma.generate`, so
 * `buncargo setup` can tell a stale client from a current one without
 * knowing where Prisma put it (Prisma 7 generates to a custom `output`).
 */

const FILENAME = "prisma-generate.json";
const isGenerateRecord = object({ schemaHash: isString });

const EXPLICIT_SCHEMA_SKIP_DIRS = new Set(["node_modules", ".git"]);
const FALLBACK_SKIP_DIRS = new Set([
	"node_modules",
	".git",
	".buncargo",
	".next",
	".nuxt",
	".svelte-kit",
	".turbo",
	"dist",
	"build",
	"out",
	"target",
	"coverage",
	"migrations",
]);

function normalizeRelative(path: string): string {
	return path.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

/** The `.prisma` files under `dir`, relative to it. */
function prismaFilesUnder(
	dir: string,
	skipDirs: ReadonlySet<string>,
): string[] {
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	return entries.flatMap((entry) => {
		const { name } = entry;
		if (entry.isDirectory()) {
			if (skipDirs.has(name)) return [];
			const nested = prismaFilesUnder(join(dir, name), skipDirs);
			return nested.map((file) => `${name}/${file}`);
		}
		return entry.isFile() && name.endsWith(".prisma") ? [name] : [];
	});
}

/** The schema's files, and the key each has in the hash: its path from `dir`. */
function schemaFiles(
	dir: string,
	schema: string,
): Array<{ key: string; path: string }> {
	const configured = resolve(dir, schema);
	let stat: Stats | undefined;
	try {
		stat = statSync(configured);
	} catch {
		// Absent: every `.prisma` file under `dir` stands in for it.
	}

	const keyOf = (path: string) => normalizeRelative(relative(dir, path));
	if (stat?.isFile()) return [{ key: keyOf(configured), path: configured }];

	const files = stat?.isDirectory()
		? prismaFilesUnder(configured, EXPLICIT_SCHEMA_SKIP_DIRS).map((file) =>
				join(configured, file),
			)
		: prismaFilesUnder(dir, FALLBACK_SKIP_DIRS).map((file) => join(dir, file));
	return files.sort().map((path) => ({ key: keyOf(path), path }));
}

/**
 * Hash of the Prisma schema under `dir`. Reads `schema` (file or multi-file
 * directory, relative to `dir` or absolute) directly when present, and falls
 * back to walking `dir` only when `schema` does not exist.
 */
export function prismaSchemaHash(
	dir: string,
	schema: string,
): string | undefined {
	const files = schemaFiles(dir, schema);
	if (files.length === 0) return undefined;

	const hash = new Bun.CryptoHasher("sha256");
	for (const { key, path } of files) {
		hash.update(key).update("\0").update(readFileSync(path));
	}
	return hash.digest("hex");
}

export function readGeneratedPrismaHash(root: string): string | undefined {
	const path = projectStateFilePath(root, FILENAME);
	return readJsonDocumentSync(path, isGenerateRecord)?.schemaHash;
}

/** Best-effort: a checkout that cannot write its state dir just re-checks. */
function recordGeneratedPrismaHash(
	root: string,
	prismaDir: string,
	schema: string,
): void {
	const schemaHash = prismaSchemaHash(prismaDir, schema);
	if (!schemaHash) return;
	try {
		writeJsonDocumentSync(projectStateFilePath(root, FILENAME), { schemaHash });
	} catch {
		// Not worth failing a start over.
	}
}

/**
 * Run `prisma.generate` through `run` and, when it succeeds, record the
 * schema it generated from. `cwd` is the Prisma directory, relative to `root`.
 */
export async function generatePrismaClient(
	root: string,
	cwd: string,
	schema: string,
	run: () => Promise<{ exitCode: number }>,
): Promise<number> {
	const { exitCode } = await run();
	if (exitCode === 0) recordGeneratedPrismaHash(root, join(root, cwd), schema);
	return exitCode;
}

/**
 * Whether `prisma.generate` has to run: the `.prisma` files for `schema`
 * under `cwd` differ from the ones buncargo last generated from. A schema it
 * cannot find runs generate.
 */
export function prismaClientStale(
	root: string,
	cwd: string,
	schema: string,
): boolean {
	const current = prismaSchemaHash(join(root, cwd), schema);
	return current === undefined || current !== readGeneratedPrismaHash(root);
}
