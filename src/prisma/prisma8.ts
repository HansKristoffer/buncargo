/**
 * What Prisma 8 answers differently: its migrations are folders that form a
 * graph of contracts, and there is no `migrate diff` and no shadow database.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isRecord, isString } from "hanzio";
import { git } from "../core/git";
import {
	arrayOf,
	type Guard,
	type Guarded,
	nullable,
	object,
	optional,
} from "../core/json-shape";
import type { PrismaNewMigrationResult } from "../types";

/** Runs the Prisma CLI in `prisma.cwd`; its stderr goes to the terminal. */
export type RunPrisma = (
	args: readonly string[],
	options: { captureStdout: boolean },
) => Promise<{ exitCode: number; stdout: string }>;

/** What a folder's `migration.json` says: the contracts it leads from and to. */
const isManifest = object({
	/** Absent (null on disk) when it starts at an empty database. */
	from: optional(nullable(isString)),
	to: isString,
});
const isMigration = object({
	dirName: isString,
	from: optional(nullable(isString)),
	to: isString,
});

/** A migration folder: an edge between two contracts, by hash. */
export type MigrationEdge = Guarded<typeof isMigration>;

const isMigrationList = object({
	spaces: arrayOf(
		object({ spaceId: isString, migrations: arrayOf(isMigration) }),
	),
});
const isEmitted = object({ contract: object({ storageHash: isString }) });
const isMigrated = object({ signature: object({ storageHash: isString }) });
const isPlanned = object({ path: optional(isString) });
const isFailure = object({
	code: isString,
	summary: isString,
	why: optional(isString),
	nextActions: optional(
		arrayOf(object({ label: isString, command: optional(isString) })),
	),
});

type Answer<T> =
	{ ok: true; result: T } | { ok: false; exitCode: number; code?: string };

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** `error` of a `--json` document, as Prisma's own terminal output words it. */
function describeFailure(error: Guarded<typeof isFailure>): string {
	const actions = (error.nextActions ?? []).map(({ label, command }) =>
		command ? `   → ${label}: ${command}` : `   → ${label}`,
	);
	return [
		`❌ [${error.code}] ${error.summary}`,
		...(error.why ? [`   ${error.why}`] : []),
		...actions,
	].join("\n");
}

/**
 * Ask Prisma for its `--json` answer, printing why it failed unless that is
 * the `expected` code. Never answers its questions: `--no-interactive` makes
 * it refuse and list them.
 */
async function askPrisma<T>(
	prisma: RunPrisma,
	args: readonly string[],
	isResult: Guard<T>,
	expected?: string,
): Promise<Answer<T>> {
	const { exitCode, stdout } = await prisma(
		[...args, "--json", "--no-interactive"],
		{ captureStdout: true },
	);
	const document = parseJson(stdout);
	const answer = isRecord(document) ? document : {};
	if (exitCode === 0 && isResult(answer.result)) {
		return { ok: true, result: answer.result };
	}

	const { error } = answer;
	if (isFailure(error)) {
		if (error.code !== expected) console.error(describeFailure(error));
		return { ok: false, exitCode: exitCode || 1, code: error.code };
	}

	if (stdout.trim() !== "") console.error(stdout.trimEnd());
	console.error(
		`❌ \`prisma ${args.join(" ")}\` gave no answer buncargo understands (exit ${exitCode}).`,
	);
	return { ok: false, exitCode: exitCode || 1 };
}

/** The app's own migrations on disk; an extension's are Prisma's business. */
async function appMigrations(
	prisma: RunPrisma,
): Promise<Answer<MigrationEdge[]>> {
	const answer = await askPrisma(
		prisma,
		["migration", "list"],
		isMigrationList,
	);
	if (!answer.ok) return answer;
	const app = answer.result.spaces.find((space) => space.spaceId === "app");
	return { ok: true, result: app?.migrations ?? [] };
}

/**
 * The contracts the migrations end at, each with the folders leading to it:
 * one in a healthy chain, more when branches each planned a migration from
 * the same contract, none without migrations or when a rollback closes the
 * graph into a circle.
 */
export function migrationHeads(
	edges: readonly MigrationEdge[],
): Array<{ hash: string; folders: string[] }> {
	// A data migration may start and end at one contract: it leads nowhere.
	const left = new Set(
		edges.filter(({ from, to }) => from !== to).map(({ from }) => from),
	);
	const ends = edges.filter(({ to }) => !left.has(to));
	const byContract = Map.groupBy(ends, ({ to }) => to);
	return Array.from(byContract, ([hash, leading]) => ({
		hash,
		folders: leading.map(({ dirName }) => dirName).sort(),
	}));
}

/** What is wrong when `edges` end at more than one contract. */
export function migrationForkProblem(
	edges: readonly MigrationEdge[],
): string | undefined {
	const heads = migrationHeads(edges);
	if (heads.length < 2) return undefined;
	const folders = heads.map((head) => head.folders.join(" and ")).sort();
	return `The migrations end at ${heads.length} different contracts (${folders.join("; ")}): branches planned them in parallel, and no migration joins them.`;
}

/** How to join a fork. */
export const MIGRATION_FORK_FIX =
	"Delete the folder only this branch has and plan it again after the other: bunx buncargo prisma migration new <name>";

/**
 * The migrations in `appDir` (`<migrations>/app`) at `ref`, leaving out
 * the folders `known` already names. Undefined when git cannot read the ref;
 * throws on a migration it cannot read, which could be the fork's other side.
 */
export function migrationEdgesAtRef(
	appDir: string,
	ref: string,
	known: ReadonlySet<string>,
): MigrationEdge[] | undefined {
	const listed = git(appDir, ["ls-tree", "-r", "--name-only", ref, "--", "."]);
	if (!listed.ok) return undefined;

	const folders = listed.stdout
		.split("\n")
		.map((path) => /^([^/]+)\/migration\.json$/.exec(path)?.[1])
		.filter((folder) => folder !== undefined)
		.filter((folder) => !known.has(folder));
	return folders.map((dirName) => {
		const shown = git(appDir, ["show", `${ref}:./${dirName}/migration.json`]);
		const manifest = shown.ok ? parseJson(shown.stdout) : undefined;
		if (!isManifest(manifest)) {
			throw new Error(
				`Cannot read ${dirName}/migration.json at ${ref}, so the migrations cannot be compared with it.`,
			);
		}
		return { dirName, from: manifest.from, to: manifest.to };
	});
}

/**
 * Check the migrations' integrity (Prisma's own `migration check`) and, with
 * `baseEdges`, that they and the base branch's end at one contract, which
 * Prisma does not check: it passes a fork that `db migrate` later refuses.
 */
export async function checkMigrationGraph(
	prisma: RunPrisma,
	baseEdges: (local: readonly MigrationEdge[]) => readonly MigrationEdge[],
): Promise<{ problem?: string; exitCode: number; count: number }> {
	const integrity = await prisma(["migration", "check"], {
		captureStdout: false,
	});
	if (integrity.exitCode !== 0) return { exitCode: 1, count: 0 };

	const local = await appMigrations(prisma);
	if (!local.ok) return { exitCode: 1, count: 0 };

	const problem = migrationForkProblem([
		...local.result,
		...baseEdges(local.result),
	]);
	return { problem, exitCode: problem ? 1 : 0, count: local.result.length };
}

/**
 * Plan a migration from where the ones on disk end to the emitted contract.
 * The start is named: Prisma's default is the contract the dev database
 * last reached (`refs/db.json`), which forks the graph when a migration on
 * disk is not applied yet, and finds nothing after a `db update`.
 */
export async function planMigration(
	prisma: RunPrisma,
	cwd: string,
	name: string,
	/** Scaffold one to write by hand, whether or not the contract changed. */
	empty: boolean,
): Promise<PrismaNewMigrationResult> {
	const migrations = await appMigrations(prisma);
	if (!migrations.ok) {
		return { status: "failed", exitCode: migrations.exitCode };
	}

	const fork = migrationForkProblem(migrations.result);
	if (fork) {
		console.error(`❌ ${fork}\n   ${MIGRATION_FORK_FIX}`);
		return { status: "failed", exitCode: 1 };
	}

	const [head] = migrationHeads(migrations.result);
	if (head === undefined && migrations.result.length > 0) {
		console.error(
			`❌ The migrations lead in a circle (a rollback), so they have no newest one. Name the start yourself: bunx buncargo prisma migration plan --name ${name} --from <migration folder>`,
		);
		return { status: "failed", exitCode: 1 };
	}
	const from = head === undefined ? [] : ["--from", head.hash];
	const planned = await askPrisma(
		prisma,
		["migration", empty ? "new" : "plan", "--name", name, ...from],
		isPlanned,
	);
	if (!planned.ok) {
		if (planned.code === "CLI.CONSENT_REQUIRED") {
			console.error(
				`   Answer it yourself: bunx buncargo prisma migration plan --name ${name} ${from.join(" ")} <the flag above>`,
			);
		}
		return { status: "failed", exitCode: planned.exitCode };
	}

	const { path } = planned.result;
	if (path === undefined) return { status: "unchanged" };

	const folder = resolve(cwd, path);
	if (empty) {
		console.error(
			`   Write it in migration.ts, then run that file, which writes the ops.json Prisma applies: node ${join(folder, "migration.ts")}`,
		);
	}
	return { status: "created", path: folder };
}

const DRIFTED = 2;
/** No migration leads to the emitted contract: drift, which the caller words. */
const NO_MIGRATION_PATH = "MIGRATION.PATH_UNREACHABLE";

/**
 * Whether the migrations on disk produce the schema: applied to the empty
 * database at `url`, they must reach the contract the schema emits today, and
 * the database must be exactly that contract. Exit codes are `migrate
 * diff`'s: 0 in sync, 2 drifted, 1 when it could not tell.
 */
export async function checkMigrations(
	prisma: RunPrisma,
	url: string,
): Promise<number> {
	// The schema's own contract, beside the committed one, which may be stale.
	const output = await mkdtemp(join(tmpdir(), "buncargo-contract-"));
	const emitted = await askPrisma(
		prisma,
		["contract", "emit", "--output-path", output],
		isEmitted,
	).finally(() => rm(output, { recursive: true, force: true }));
	if (!emitted.ok) return 1;

	const migrated = await askPrisma(
		prisma,
		["db", "migrate", "--no-advance-ref", "--db", url],
		isMigrated,
		NO_MIGRATION_PATH,
	);
	if (!migrated.ok) return migrated.code === NO_MIGRATION_PATH ? DRIFTED : 1;

	if (
		emitted.result.contract.storageHash !==
		migrated.result.signature.storageHash
	) {
		console.error(
			"❌ contract.json is not what the schema says now. Emit and commit it: bunx buncargo prisma contract emit",
		);
		return DRIFTED;
	}

	const verified = await prisma(["db", "verify", "--strict", "--db", url], {
		captureStdout: true,
	});
	if (verified.exitCode === 0) return 0;
	if (verified.stdout.trim() !== "") console.error(verified.stdout.trimEnd());
	return verified.exitCode === 4 ? DRIFTED : 1;
}

/** `migration status`: where the database stands, asked after a failed `db migrate`. */
export const PRISMA8_STATUS =
	"bunx --no-install prisma migration status --json --no-interactive";

const isStatus = object({
	result: object({
		spaces: arrayOf(
			object({
				spaceId: isString,
				origin: isString,
				state: isString,
			}),
		),
	}),
});

/** What {@link prisma8Advice} is told about the database a `db migrate` failed on. */
export interface Prisma8Failure {
	/** `migration status --json`'s answer. */
	status: string;
	/** The database has Prisma 7's `_prisma_migrations`. */
	madeByPrisma7: boolean;
	/** How this machine runs buncargo: `bunx buncargo`. */
	cli: string;
}

/** The buncargo command that gets a dev database past a failed `db migrate`, if one does. */
export function prisma8Advice({
	status,
	madeByPrisma7,
	cli,
}: Prisma8Failure): string | undefined {
	const document = parseJson(status);
	if (!isStatus(document)) return undefined;
	const app = document.result.spaces.find((space) => space.spaceId === "app");
	if (!app) return undefined;

	if (app.origin === "unsigned" && madeByPrisma7) {
		return `Prisma 7 made this database, so Prisma 8 has no record of it. Record it once, which changes no table: ${cli} prisma db sign (with newer migrations on top of the first, name the one it matches: ${cli} prisma db sign <migration folder>)`;
	}

	if (app.origin === "signature-not-in-graph") {
		return `The database is at a contract this checkout's migrations do not have (another branch's, or the chain was rewritten). ${cli} prisma db update moves it to this checkout's contract and asks before losing data. Recreating it drops its data: ${cli} dev --reset --yes. Ask before running that.`;
	}

	if (app.state === "no-path") {
		return `The contract has changes no migration contains. Write one: ${cli} prisma migration new <name>. To try the change without a migration: ${cli} prisma db update`;
	}

	return undefined;
}
