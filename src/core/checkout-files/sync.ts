import {
	existsSync,
	lstatSync,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { parseEnv } from "node:util";
import {
	getErrorMessage,
	isOneOf,
	isRecord,
	isString,
	typedSwitch,
	typedSwitchGroup,
} from "hanzio";
import { git, gitIgnoreBatch } from "../git";
import { type Guarded, object } from "../json-shape";
import {
	readJsonDocumentSync,
	writeFileAtomicSync,
	writeJsonDocumentSync,
} from "../registry-file";
import { isCI } from "../runtime-flags";
import { sha256Hex } from "../sha256";
import {
	getProjectStateDir,
	projectStateFilePath,
	projectStateRelPath,
} from "../state-paths";
import { formatStep, formatWarn } from "../style";
import { DotenvMergeError, type MergeSide, mergeDotenv } from "./dotenv-merge";
import { resolveRepoKey } from "./repo-key";
import { type CheckoutFileSpec, declaredCheckoutFiles } from "./spec";
import {
	MAX_FILE_BYTES,
	type Manifest,
	readStoreData,
	readStoreManifest,
	type StoreData,
	type StoreWrite,
	storeDir,
	withStoreLock,
	writeStoreEntries,
} from "./store";

/**
 * Keeping each checkout's copy of its checkout files in step with the file
 * store, without ever overwriting local edits. The table it implements is in
 * docs/internals/checkout-files.md; {@link syncAction} is that table.
 */

export type FileState =
	"in-sync" | "store-newer" | "local-edits" | "conflict" | "missing";

/**
 * Whether the checkout's copy is still its template as copied, which counts
 * as no copy until the store has the same: an unfilled template is never
 * stored (from there agentgate would carry it over real values on other
 * machines), and the store's copy replaces it.
 */
function isUnfilledTemplate(
	local: string | undefined,
	store: string | undefined,
	template: string | undefined,
): boolean {
	return local !== undefined && local === template && local !== store;
}

/**
 * A file's state from the hashes of the checkout's copy, its base, the
 * store's and the configured template's.
 */
export function fileState(
	local: string | undefined,
	base: string | undefined,
	store: string | undefined,
	template: string | undefined,
): FileState {
	if (local === undefined || isUnfilledTemplate(local, store, template))
		return store === undefined ? "missing" : "store-newer";
	if (store === undefined) return "local-edits";
	if (local === store) return "in-sync";
	if (base === local) return "store-newer";
	if (base === undefined || base === store) return "local-edits";
	return "conflict";
}

export type SyncAction =
	| "none"
	| "record-base"
	/** store → checkout */
	| "copy"
	/** checkout → store */
	| "adopt"
	/** the template → checkout, not stored */
	| "template"
	/** local edits or a conflict: left alone */
	| "leave";

export function syncAction(
	local: string | undefined,
	base: string | undefined,
	store: string | undefined,
	template: string | undefined,
): SyncAction {
	if (local === undefined) return store === undefined ? "template" : "copy";
	if (isUnfilledTemplate(local, store, template))
		return store === undefined ? "none" : "copy";
	if (store === undefined) return "adopt";
	if (local === store) return base === local ? "none" : "record-base";
	if (base === local) return "copy";
	return "leave";
}

export interface CheckoutFileStatus {
	path: string;
	state: FileState;
	machine: boolean;
	/** Why buncargo will not read or write this file, when it will not. */
	refusal?: string;
	/** A conflict `files merge` can resolve: every copy reads as dotenv. */
	mergeable?: boolean;
}

export interface CheckoutFilesReport {
	repoKey: string;
	files: CheckoutFileStatus[];
}

const STATE_FILE = "files.json";

const isSyncedFile = object({ base: isString });
const isCheckoutState = object({
	version: isOneOf([1] as const),
	files: isRecord,
});
type CheckoutState = Record<string, Guarded<typeof isSyncedFile>>;

/** A file never synced, or whose entry is damaged, starts without a base. */
function readCheckoutState(root: string): CheckoutState {
	const path = projectStateFilePath(root, STATE_FILE);
	const files = readJsonDocumentSync(path, isCheckoutState)?.files ?? {};
	return Object.fromEntries(
		Object.entries(files).flatMap(([name, entry]) =>
			isSyncedFile(entry) ? [[name, entry]] : [],
		),
	);
}

function writeCheckoutState(root: string, files: CheckoutState): void {
	writeJsonDocumentSync(projectStateFilePath(root, STATE_FILE), {
		version: 1,
		files,
	});
}

/**
 * The base's content, `.buncargo/files-base/<path>`, for `files merge`. Read
 * only when its hash is still the recorded base.
 */
function baseCopyPath(root: string, path: string): string {
	return join(getProjectStateDir(root), "files-base", ...path.split("/"));
}

function readBaseCopy(
	root: string,
	path: string,
	base: string | undefined,
): Buffer | undefined {
	if (!base) return undefined;
	try {
		const data = readFileSync(baseCopyPath(root, path));
		return sha256Hex(data) === base ? data : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The bytes to write as `view`'s base copy when it is missing or stale (a sync
 * that wrote none, or a crash between the copy and the state) and either side
 * still holds the base, so a later `files merge` is three-way.
 */
function baseCopyRepair(root: string, view: View): Buffer | undefined {
	if (!view.base || readBaseCopy(root, view.spec.path, view.base))
		return undefined;
	if (view.base === view.local.hash) return view.local.data;
	if (view.store?.kind === "ok" && view.base === view.store.hash)
		return view.store.data;
	return undefined;
}

/** Owner-only, like the store's files: a base copy holds the same secrets. */
function writeBaseCopy(root: string, path: string, data: Uint8Array): void {
	const modes = { mode: 0o600, dirMode: 0o700 };
	writeFileAtomicSync(baseCopyPath(root, path), data, modes);
}

/** Record `data` as the base of `path`: its hash in the state, its content beside it. */
function recordBase(
	root: string,
	state: CheckoutState,
	path: string,
	data: Uint8Array,
	hash: string,
): void {
	writeBaseCopy(root, path, data);
	state[path] = { base: hash };
}

/**
 * The checkout's copy: its bytes and their hash, or why it cannot be used
 * (a symlink, outside the checkout, too large), or neither when it is missing.
 */
type Local =
	| { data: Buffer; hash: string; refusal?: undefined }
	| { data?: undefined; hash?: undefined; refusal?: string };

function checkoutPath(root: string, path: string): string {
	return join(root, ...path.split("/"));
}

/** A checkout file as it is on disk, refusing what buncargo must not touch. */
function readLocal(root: string, path: string, realRoot: string): Local {
	const full = checkoutPath(root, path);
	// A symlinked parent directory would put the file outside the checkout.
	let ancestor = dirname(full);
	while (!existsSync(ancestor)) ancestor = dirname(ancestor);
	const real = realpathSync(ancestor);
	if (real !== realRoot && !real.startsWith(realRoot + sep))
		return { refusal: "is outside the checkout (through a symlink)" };

	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(full);
	} catch {
		return {};
	}
	if (stat.isSymbolicLink()) return { refusal: "is a symlink" };
	if (!stat.isFile()) return { refusal: "is not a regular file" };
	if (stat.size > MAX_FILE_BYTES) return { refusal: "is larger than 1 MiB" };
	const data = readFileSync(full);
	return { data, hash: sha256Hex(data) };
}

/** Keep a copy about to be replaced; returns where, relative to the checkout. */
function backUp(
	root: string,
	path: string,
	data: Uint8Array,
	now = new Date(),
): string {
	const stamp = now.toISOString().replace(/[:.]/g, "-");
	const backup = projectStateRelPath("files-backup", stamp, path);
	writeLocal(root, backup, data);
	return backup;
}

function writeLocal(root: string, path: string, data: Uint8Array): void {
	const full = checkoutPath(root, path);
	let mode = 0o600;
	try {
		mode = statSync(full).mode & 0o777;
	} catch {
		// new file: owner-only, it holds secrets
	}
	writeFileAtomicSync(full, data, { mode, dirMode: 0o755 });
}

/**
 * Paths git would let through: tracked, or not ignored. One `git
 * check-ignore` for every path, and `git ls-files` only to word a refusal.
 */
export function gitignoreRefusals(
	root: string,
	paths: readonly string[],
): Map<string, string> {
	const refusals = new Map<string, string>();
	const ignoredPaths = gitIgnoreBatch(root, paths);
	if (!ignoredPaths) {
		for (const path of paths)
			refusals.set(path, "could not be checked against .gitignore");
		return refusals;
	}
	const rest = paths.filter((path) => !ignoredPaths.has(path));
	if (rest.length === 0) return refusals;
	const tracked = new Set(
		git(root, ["ls-files", "-z", "--", ...rest]).stdout.split("\0"),
	);
	for (const path of rest)
		refusals.set(
			path,
			tracked.has(path) ? "is tracked by git" : "is not gitignored",
		);
	return refusals;
}

/**
 * The store's copy: its entry's hash, and its bytes unless they are
 * `unreadable`. The hash alone decides the file's state, so a torn data file
 * is a copy not readable yet, never a missing one to adopt a checkout's over.
 */
type StoreCopy = { hash: string } & StoreData;

interface View {
	spec: CheckoutFileSpec;
	local: Local;
	base?: string;
	store?: StoreCopy;
	/** Not read for a file in sync, whose state it cannot change. */
	template?: Local;
}

interface Opened {
	repoKey: string;
	dir: string;
	/** Undefined when the store does not exist yet. */
	manifest?: Manifest;
	state: CheckoutState;
	views: View[];
}

/** The checkout's store and every selected file's three versions. */
export function openCheckoutFiles(
	root: string,
	specs: readonly CheckoutFileSpec[],
): Opened {
	const repoKey = resolveRepoKey(root);
	if (!repoKey)
		throw new Error(
			`${root} is not in a git repository, and checkout files need one.`,
		);
	return readOpened(root, specs, repoKey);
}

function readOpened(
	root: string,
	specs: readonly CheckoutFileSpec[],
	repoKey: string,
): Opened {
	const dir = storeDir(repoKey);
	const manifest = readStoreManifest(dir);
	const state = readCheckoutState(root);
	const realRoot = realpathSync(root);
	const views = specs.map((spec): View => {
		const { path, template } = spec;
		const local = readLocal(root, path, realRoot);
		const base = state[path]?.base;
		const entry = manifest?.files[path];

		// Already in sync: skip reading the store blob and the template.
		if (local.data && entry?.sha256 === local.hash) {
			const store = { kind: "ok", data: local.data, hash: local.hash } as const;
			return { spec, local, base, store };
		}
		return {
			spec,
			local,
			base,
			store: entry && {
				hash: entry.sha256,
				...readStoreData(dir, path, entry),
			},
			template: template ? readLocal(root, template, realRoot) : undefined,
		};
	});
	return { repoKey, dir, manifest, state, views };
}

/** What {@link fileState} and {@link syncAction} decide from, in their order. */
function hashesOf(view: View) {
	const { local, base, store, template } = view;
	return [local.hash, base, store?.hash, template?.hash] as const;
}

/**
 * {@link mergeDotenv} on the copies' bytes. Bytes that are not UTF-8 throw a
 * TypeError.
 */
function mergeCopies(
	base: Uint8Array | undefined,
	local: Uint8Array,
	store: Uint8Array,
	take?: ReadonlyMap<string, MergeSide>,
) {
	const decoder = new TextDecoder("utf-8", { fatal: true });
	return mergeDotenv(
		decoder.decode(base),
		decoder.decode(local),
		decoder.decode(store),
		take,
	);
}

/** Whether `files merge` would read the checkout's copy, the store's and the base as dotenv. */
function isMergeable(root: string, view: View): boolean {
	if (!view.local.data || view.store?.kind !== "ok") return false;
	const base = readBaseCopy(root, view.spec.path, view.base);
	try {
		mergeCopies(base, view.local.data, view.store.data);
		return true;
	} catch {
		return false;
	}
}

function reportOf(
	root: string,
	opened: Opened,
	refusals: ReadonlyMap<string, string>,
): CheckoutFilesReport {
	return {
		repoKey: opened.repoKey,
		files: opened.views.map((view) => {
			const refusal = view.local.refusal ?? refusals.get(view.spec.path);
			const state = fileState(...hashesOf(view));
			return {
				path: view.spec.path,
				state,
				machine: view.spec.machine,
				...(refusal ? { refusal } : {}),
				...(state === "conflict" && !refusal
					? { mergeable: isMergeable(root, view) }
					: {}),
			};
		}),
	};
}

/** The configured files named in `paths`, all of them when none are named. */
export function selectSpecs(
	specs: readonly CheckoutFileSpec[],
	paths: readonly string[],
): CheckoutFileSpec[] {
	if (paths.length === 0) return [...specs];
	return paths.map((path) => {
		const spec = specs.find((entry) => entry.path === path);
		if (!spec)
			throw new Error(
				`${path} is not in options.checkoutFiles (${specs.map((entry) => entry.path).join(", ") || "none configured"}).`,
			);
		return spec;
	});
}

/** Every file's state, refusals included. Reads only. */
export function inspectCheckoutFiles(
	root: string,
	specs: readonly CheckoutFileSpec[],
): CheckoutFilesReport {
	const opened = openCheckoutFiles(root, specs);
	return reportOf(
		root,
		opened,
		gitignoreRefusals(
			root,
			opened.views.map((view) => view.spec.path),
		),
	);
}

const lastReports = new Map<string, CheckoutFilesReport>();

/**
 * What the last sync in this process found for a checkout, so `dev`'s check
 * reports it without forking git again.
 */
export function lastSyncReport(root: string): CheckoutFilesReport | undefined {
	return lastReports.get(root);
}

function warnRefusal(path: string, refusal: string): void {
	let fix = "";
	if (refusal === "is not gitignored")
		fix = " `buncargo setup` adds it to .gitignore.";
	else if (refusal === "is tracked by git")
		fix = ` Untrack it with \`git rm --cached ${path}\` and gitignore it.`;

	console.error(formatWarn(`Skipped ${path}: it ${refusal}.${fix}`));
}

/**
 * Apply the sync table to a checkout (`pull` and every command's load).
 *
 * Reads without the lock; only when something has to be written does it take
 * the store's lock and read again, so the common, in-step case writes nothing
 * and forks git once.
 */
export async function syncCheckoutFiles(
	root: string,
	specs: readonly CheckoutFileSpec[],
	options: {
		/** Only these files. */
		paths?: readonly string[];
		/** Back up local edits and take the store's copy. */
		force?: boolean;
		/** Only when a store exists, so a CI run never invents one. */
		ci?: boolean;
	} = {},
): Promise<CheckoutFilesReport> {
	const selected = selectSpecs(specs, options.paths ?? []);
	let opened = openCheckoutFiles(root, selected);

	if (options.ci && !opened.manifest) {
		// Nothing to sync from, and a CI job's files are its own business.
		const report = { repoKey: opened.repoKey, files: [] };
		if (!options.paths) lastReports.set(root, report);
		return report;
	}

	const plan = (view: View): Planned => {
		const action = syncAction(...hashesOf(view));
		const planned =
			action === "leave" && options.force && view.store ? "force" : action;
		const takesStoreData = planned === "copy" || planned === "force";
		if (takesStoreData && view.store?.kind === "unreadable") return "wait";
		if (planned === "template" && !view.template?.data) return "none";
		return planned;
	};
	const needsWrite = (view: View) => {
		const action = plan(view);
		return action === "record-base" || WRITES_A_FILE.has(action);
	};
	const needsBaseCopy = (view: View) =>
		baseCopyRepair(root, view) !== undefined;

	let refusals = new Map<string, string>();
	if (opened.views.some(needsWrite) || opened.views.some(needsBaseCopy))
		await withStoreLock(opened.dir, () => {
			opened = readOpened(root, selected, opened.repoKey);
			if (opened.views.some(needsWrite)) {
				refusals = apply(root, opened, plan);
				opened = readOpened(root, selected, opened.repoKey);
			}
			for (const view of opened.views) {
				const data = baseCopyRepair(root, view);
				if (data) writeBaseCopy(root, view.spec.path, data);
			}
		});

	const report = reportOf(root, opened, refusals);

	for (const view of opened.views) {
		if (plan(view) !== "wait") continue;
		const path = view.spec.path;
		console.error(
			formatWarn(
				`Left ${path} alone: ${unreadableStoreCopy(path, "the command")}`,
			),
		);
	}

	for (const { path, state, refusal, mergeable } of report.files) {
		if (state !== "conflict" || refusal) continue;
		const keep = mergeable
			? `Merge them key by key with \`buncargo files merge ${path}\`, keep`
			: "Keep";
		console.error(
			formatWarn(
				`${path} has local edits and the file store changed too. ${keep} yours with \`buncargo files save ${path}\`, or take the store's with \`buncargo files pull --force ${path}\` (yours is backed up).`,
			),
		);
	}

	if (!options.paths) lastReports.set(root, report);
	return report;
}

/** Why a store copy whose bytes are unreadable was not used, and the fix. */
function unreadableStoreCopy(path: string, retry: string): string {
	return `the file store's copy does not match its manifest entry, so another program is writing it or it was torn. Run ${retry} again; if this stays, \`buncargo files save ${path}\` stores this checkout's copy.`;
}

/** `wait`: a copy from the store whose bytes are unreadable for now. */
type Planned = SyncAction | "force" | "wait";

/** What writes the file itself, here or in the store, so git must ignore it. */
const WRITES_A_FILE: ReadonlySet<Planned> = new Set([
	"copy",
	"force",
	"adopt",
	"template",
]);

/** Carry out a plan under the lock; returns the gitignore refusals it met. */
function apply(
	root: string,
	opened: Opened,
	plan: (view: View) => Planned,
): Map<string, string> {
	const now = new Date();
	const planned = opened.views.map((view) => ({ view, action: plan(view) }));
	const refusals = gitignoreRefusals(
		root,
		planned
			.filter(({ action }) => WRITES_A_FILE.has(action))
			.map(({ view }) => view.spec.path),
	);

	const storeWrites: StoreWrite[] = [];
	const state = { ...opened.state };
	for (const { view, action } of planned) {
		const { path, machine } = view.spec;
		const refusal = view.local.refusal ?? refusals.get(path);
		if (refusal && WRITES_A_FILE.has(action)) {
			warnRefusal(path, refusal);
			continue;
		}
		typedSwitch(action, {
			"record-base": () => {
				if (view.local.data)
					recordBase(root, state, path, view.local.data, view.local.hash);
			},
			...typedSwitchGroup(action, ["copy", "force"], (copying) => {
				if (view.store?.kind !== "ok") return;
				if (copying === "force" && view.local.data) {
					const backup = backUp(root, path, view.local.data, now);
					console.error(
						formatStep(
							`Replaced ${path} with the file store's copy; yours is in ${backup}`,
						),
					);
				} else {
					const message = view.local.data
						? `Updated ${path} from the file store`
						: `Copied ${path} from the file store`;
					console.error(formatStep(message));
				}

				writeLocal(root, path, view.store.data);
				recordBase(root, state, path, view.store.data, view.store.hash);
			}),
			adopt: () => {
				if (!view.local.data) return;
				storeWrites.push({ path, data: view.local.data, machine });
				recordBase(root, state, path, view.local.data, view.local.hash);
				console.error(formatStep(`Saved ${path} to the file store`));
			},
			template: () => {
				if (!view.template?.data) return;
				// Not stored: a load adopts the copy once it is filled in.
				writeLocal(root, path, view.template.data);
				console.error(
					formatStep(`Created ${path} from ${view.spec.template}; fill it in`),
				);
			},
			...typedSwitchGroup(action, ["none", "leave", "wait"], () => {}),
		});
	}

	if (storeWrites.length > 0)
		writeStoreEntries(opened.dir, opened.manifest, storeWrites, now);
	writeCheckoutState(root, state);
	return refusals;
}

/**
 * Checkout → store: share local edits with every other checkout. Refuses a
 * file it cannot read or that git does not ignore.
 */
export async function saveCheckoutFiles(
	root: string,
	specs: readonly CheckoutFileSpec[],
	paths: readonly string[],
): Promise<{ failed: string[] }> {
	const selected = selectSpecs(specs, paths);
	const first = openCheckoutFiles(root, selected);
	const failed: string[] = [];
	await withStoreLock(first.dir, () => {
		const opened = readOpened(root, selected, first.repoKey);
		const refusals = gitignoreRefusals(
			root,
			opened.views
				.filter((view) => view.local.data)
				.map((view) => view.spec.path),
		);
		const writes: StoreWrite[] = [];
		const state = { ...opened.state };
		for (const view of opened.views) {
			const { path, machine } = view.spec;
			const refusal = view.local.refusal ?? refusals.get(path);
			if (refusal || !view.local.data) {
				failed.push(path);
				if (refusal) warnRefusal(path, refusal);
				else
					console.error(
						formatWarn(`${path} is not in this checkout; nothing to save.`),
					);
				continue;
			}
			writes.push({ path, data: view.local.data, machine });
			recordBase(root, state, path, view.local.data, view.local.hash);
			if (view.store?.hash !== view.local.hash)
				console.error(formatStep(`Saved ${path} to the file store`));
		}
		if (writes.length > 0)
			writeStoreEntries(opened.dir, opened.manifest, writes);
		writeCheckoutState(root, state);
	});
	return { failed };
}

export interface MergeResult {
	/** Keys changed on both sides that `take` left open; nothing was written. */
	conflicts: string[];
	/** The checkout's copy or the store's changed. */
	merged: boolean;
	/**
	 * The last synced copy was known. Without it every difference is an
	 * addition or a conflict, so a key removed on one side comes back.
	 */
	base: boolean;
	/** The checkout's copy, the store's and the base this merge read, as one hash. */
	inputs: string;
}

/** Answers to the conflicts of the merge that read `inputs`. */
export interface MergeAnswers {
	take: ReadonlyMap<string, MergeSide>;
	inputs: string;
}

/**
 * `files merge`: merge the checkout's dotenv copy and the store's key by key,
 * from the last synced copy, and write the result to both. Resolves the
 * conflicts named in `take`, and in `answered` while the copies are still
 * the ones they were answered for (the questions are asked outside the
 * lock); any others are returned and nothing is written.
 */
export async function mergeCheckoutFile(
	root: string,
	specs: readonly CheckoutFileSpec[],
	path: string,
	{
		take,
		answered,
	}: { take: ReadonlyMap<string, MergeSide>; answered?: MergeAnswers },
): Promise<MergeResult> {
	const selected = selectSpecs(specs, [path]);
	const first = openCheckoutFiles(root, selected);
	return withStoreLock(first.dir, () => {
		const opened = readOpened(root, selected, first.repoKey);
		const [view] = opened.views;
		const { local, store } = view;

		if (!local.data)
			throw new Error(
				local.refusal
					? `Cannot merge ${path}: it ${local.refusal}.`
					: `${path} is not in this checkout. \`buncargo files pull ${path}\` copies the store's.`,
			);
		if (!store)
			throw new Error(
				`The file store has no ${path}. \`buncargo files save ${path}\` stores this checkout's.`,
			);
		if (store.kind === "unreadable")
			throw new Error(
				`Cannot merge ${path}: ${unreadableStoreCopy(path, "the merge")}`,
			);
		const refusal = gitignoreRefusals(root, [path]).get(path);
		if (refusal) throw new Error(`Cannot merge ${path}: it ${refusal}.`);

		// `inputs` hashes what this merge read, so answers asked outside the lock
		// apply only while the copies are still the ones they were asked about.
		const baseData = readBaseCopy(root, path, view.base);
		const base = baseData !== undefined;
		const inputs = sha256Hex(
			`${local.hash}:${store.hash}:${base ? view.base : ""}`,
		);
		if (local.hash === store.hash)
			return { conflicts: [], merged: false, base, inputs };

		const answers = answered?.inputs === inputs ? answered.take : [];

		let result: ReturnType<typeof mergeDotenv>;
		try {
			result = mergeCopies(
				baseData,
				local.data,
				store.data,
				new Map([...take, ...answers]),
			);
		} catch (error) {
			let reason: string | undefined;
			if (error instanceof DotenvMergeError) reason = error.message;
			else if (error instanceof TypeError) reason = "It is not UTF-8 text.";
			if (!reason) throw error;

			throw new Error(
				`Cannot merge ${path}: only dotenv files merge key by key. ${reason} Keep yours with \`buncargo files save ${path}\`, or take the store's with \`buncargo files pull --force ${path}\`.`,
			);
		}
		if (result.text === undefined)
			return { conflicts: result.conflicts, merged: false, base, inputs };

		const data = Buffer.from(result.text);
		const hash = sha256Hex(data);

		let backup: string | undefined;
		if (hash !== local.hash) {
			backup = backUp(root, path, local.data);
			writeLocal(root, path, data);
		}
		if (hash !== store.hash)
			writeStoreEntries(opened.dir, opened.manifest, [
				{ path, data, machine: view.spec.machine },
			]);

		const state = { ...opened.state };
		recordBase(root, state, path, data, hash);
		writeCheckoutState(root, state);

		console.error(
			formatStep(
				backup
					? `Merged ${path} into this checkout and the file store; your copy before the merge is in ${backup}`
					: `Merged ${path} into the file store`,
			),
		);
		return { conflicts: [], merged: true, base, inputs };
	});
}

/** Keys added, removed and changed from the store's copy to the checkout's. Never values. */
export function dotenvKeyDiff(
	checkout: Uint8Array,
	store: Uint8Array,
): { added: string[]; removed: string[]; changed: string[] } {
	const decoder = new TextDecoder();
	const mine = parseEnv(decoder.decode(checkout));
	const theirs = parseEnv(decoder.decode(store));
	const keys = (values: object) => Object.keys(values).sort();
	return {
		added: keys(mine).filter((key) => !(key in theirs)),
		removed: keys(theirs).filter((key) => !(key in mine)),
		changed: keys(mine).filter(
			(key) => key in theirs && mine[key] !== theirs[key],
		),
	};
}

/**
 * The loader's sync: run before `envFiles` are read, so a fresh checkout has
 * them. A failure is a warning, never a failed load; a required `envFiles`
 * entry that is still missing gets an error naming the fix.
 */
export async function syncConfiguredCheckoutFiles(
	root: string,
	config: Readonly<Record<string, unknown>>,
): Promise<void> {
	const options = isRecord(config.options) ? config.options : {};
	// An invalid value is reported by config validation, with the others.
	const specs = declaredCheckoutFiles(options.checkoutFiles);
	if (specs.length === 0) return;
	try {
		await syncCheckoutFiles(root, specs, { ci: isCI() });
	} catch (error) {
		const reason = getErrorMessage(error);
		console.error(formatWarn(`Checkout files were not synced: ${reason}`));
	}

	const envFiles = Array.isArray(options.envFiles) ? options.envFiles : [];
	for (const entry of envFiles) {
		const file = typeof entry === "string" ? { path: entry } : entry;
		if (file?.optional || typeof file?.path !== "string") continue;
		const spec = specs.find(
			(candidate) =>
				resolve(root, file.path) === checkoutPath(root, candidate.path),
		);
		if (spec && !existsSync(checkoutPath(root, spec.path)))
			throw new Error(
				`${spec.path} is missing, and this machine's file store does not have it. Run \`buncargo files save ${spec.path}\` in a checkout that has it, or \`buncargo files export\` on a machine that has it and \`buncargo files import\` here.`,
			);
	}
}
