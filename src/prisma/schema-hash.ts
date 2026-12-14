import {
	type Dirent,
	existsSync,
	readdirSync,
	readFileSync,
	statSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { isRecord } from "hanzio";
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

function collectPrismaFiles(
	root: string,
	skipDirs: ReadonlySet<string>,
	prefix = "",
	out: string[] = [],
): string[] {
	const dir = prefix ? join(root, prefix) : root;
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const entry of entries) {
		if (entry.isDirectory()) {
			if (skipDirs.has(entry.name)) continue;
			collectPrismaFiles(
				root,
				skipDirs,
				prefix ? `${prefix}/${entry.name}` : entry.name,
				out,
			);
		} else if (entry.isFile() && entry.name.endsWith(".prisma")) {
			out.push(prefix ? `${prefix}/${entry.name}` : entry.name);
		}
	}
	return out;
}

function resolveSchemaFiles(
	dir: string,
	schema: string,
): Array<{ key: string; path: string }> {
	if (schema) {
		const configuredPath = resolve(dir, schema);
		const keyPrefix = normalizeRelative(relative(dir, configuredPath));
		try {
			const stat = statSync(configuredPath);
			if (stat.isFile()) {
				return [{ key: keyPrefix, path: configuredPath }];
			}
			if (stat.isDirectory()) {
				return collectPrismaFiles(configuredPath, EXPLICIT_SCHEMA_SKIP_DIRS)
					.sort()
					.map((file) => ({
						key: keyPrefix ? `${keyPrefix}/${file}` : file,
						path: join(configuredPath, file),
					}));
			}
		} catch {
			// Fall back to walking `dir` when the configured schema path is absent.
		}
	}
	return collectPrismaFiles(dir, FALLBACK_SKIP_DIRS)
		.sort()
		.map((file) => ({ key: file, path: join(dir, file) }));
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
	if (!existsSync(dir)) return undefined;
	const files = resolveSchemaFiles(dir, schema);
	if (files.length === 0) return undefined;

	const hash = new Bun.CryptoHasher("sha256");
	for (const { key, path } of files) {
		hash.update(key).update("\0").update(readFileSync(path));
	}
	return hash.digest("hex");
}

export function readGeneratedPrismaHash(root: string): string | undefined {
	return readJsonDocumentSync(projectStateFilePath(root, FILENAME), (value) =>
		isRecord(value) && typeof value.schemaHash === "string"
			? { schemaHash: value.schemaHash }
			: undefined,
	)?.schemaHash;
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
