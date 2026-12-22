import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { sha256Hex } from "../sha256";
import {
	NOT_CI,
	useEnv,
	useTempDirs,
	useTempHome,
	withEnv,
} from "../test-env.testing";
import {
	type CheckoutFileSpec,
	checkoutFileErrors,
	declaredCheckoutFiles,
} from "./spec";
import {
	MAX_FILE_BYTES,
	readManifest,
	readStoreManifest,
	storeDir,
	writeStoreEntries,
} from "./store";
import {
	dotenvKeyDiff,
	fileState,
	gitignoreRefusals,
	inspectCheckoutFiles,
	mergeCheckoutFile,
	saveCheckoutFiles,
	syncAction,
	syncCheckoutFiles,
	syncConfiguredCheckoutFiles,
} from "./sync";

const KEY = "github.com/acme/app";
const ENV = ".env.local";

function git(cwd: string, ...args: string[]): string {
	const result = spawnSync("git", args, { cwd, encoding: "utf-8" });
	if (result.status !== 0)
		throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
	return result.stdout;
}

interface Repo {
	dir: string;
	root: string;
	store: string;
}

useTempHome();
const tempDir = useTempDirs();

/** What was said on stderr. */
const lines: string[] = [];
let stderr: ReturnType<typeof spyOn>;
beforeEach(() => {
	lines.length = 0;
	stderr = spyOn(console, "error").mockImplementation((line: string) => {
		lines.push(line);
	});
});
afterEach(() => stderr.mockRestore());

function makeRepo(): Repo {
	const dir = tempDir("buncargo-files-");
	const root = join(dir, "app");
	mkdirSync(root);
	git(root, "init", "-q", "-b", "main");
	git(root, "remote", "add", "origin", "https://github.com/Acme/App.git");
	writeFileSync(
		join(root, ".gitignore"),
		".env*\n!.env.example\n.buncargo/\napps/*/.env\n",
	);
	return { dir, root, store: storeDir(KEY) };
}

const spec = (path = ENV, extra: Partial<CheckoutFileSpec> = {}) => [
	{ path, machine: false, ...extra },
];

function sync(
	repo: Repo,
	specs = spec(),
	options: Parameters<typeof syncCheckoutFiles>[2] = {},
) {
	return syncCheckoutFiles(repo.root, specs, options);
}

function writeLocal(repo: Repo, text: string, path = ENV): void {
	mkdirSync(dirname(join(repo.root, path)), { recursive: true });
	writeFileSync(join(repo.root, path), text);
}

function readLocal(repo: Repo, path = ENV): string | undefined {
	const full = join(repo.root, path);
	return existsSync(full) ? readFileSync(full, "utf8") : undefined;
}

function seedStore(
	repo: Repo,
	text: string,
	path = ENV,
	machine = false,
): void {
	writeStoreEntries(repo.store, readStoreManifest(repo.store), [
		{ path, data: Buffer.from(text), machine },
	]);
}

function readStore(repo: Repo, path = ENV): string | undefined {
	const full = join(repo.store, "data", ...path.split("/"));
	return existsSync(full) ? readFileSync(full, "utf8") : undefined;
}

/** Cut the store's data file short, as a crash mid-write leaves it. */
function tearStoreData(repo: Repo, path = ENV): void {
	const full = join(repo.store, "data", ...path.split("/"));
	writeFileSync(full, readFileSync(full).subarray(0, 4));
}

function readBase(repo: Repo, path = ENV): string | undefined {
	try {
		return JSON.parse(
			readFileSync(join(repo.root, ".buncargo", "files.json"), "utf8"),
		).files[path]?.base;
	} catch {
		return undefined;
	}
}

/** The one copy backed up before it was replaced, if any was. */
function readBackup(repo: Repo): string | undefined {
	const backups = join(repo.root, ".buncargo", "files-backup");
	if (!existsSync(backups)) return undefined;
	const [stamp, ...more] = readdirSync(backups);
	expect(more).toEqual([]);
	return readFileSync(join(backups, stamp, ENV), "utf8");
}

const hash = (text: string) => sha256Hex(Buffer.from(text));

describe("the sync table", () => {
	const [l, b, s, x] = ["local", "base", "store", "other"].map(hash);
	it.each([
		["missing", "present", undefined, undefined, s, "copy", "store-newer"],
		[
			"missing",
			"missing",
			undefined,
			undefined,
			undefined,
			"template",
			"missing",
		],
		[
			"present, no base",
			"missing",
			l,
			undefined,
			undefined,
			"adopt",
			"local-edits",
		],
		["present, no base", "equal", l, undefined, l, "record-base", "in-sync"],
		["present, no base", "different", l, undefined, s, "leave", "local-edits"],
		["equal to base", "changed", b, b, s, "copy", "store-newer"],
		["changed", "equal to base", l, b, b, "leave", "local-edits"],
		["changed", "changed and different", l, b, x, "leave", "conflict"],
		["equal to base", "equal", l, l, l, "none", "in-sync"],
	] as const)(
		"checkout %s, store %s",
		(_local, _store, local, base, store, action, state) => {
			expect(syncAction(local, base, store, x)).toBe(action);
			expect(fileState(local, base, store, x)).toBe(state);
		},
	);

	it.each([
		["missing", undefined, undefined, "none", "missing"],
		["present", undefined, s, "copy", "store-newer"],
		["present, after a base", l, s, "copy", "store-newer"],
		["the same template", undefined, l, "record-base", "in-sync"],
	] as const)(
		"checkout an unfilled template copy, store %s",
		(_store, base, store, action, state) => {
			expect(syncAction(l, base, store, l)).toBe(action);
			expect(fileState(l, base, store, l)).toBe(state);
		},
	);
});

describe("syncCheckoutFiles", () => {
	it("copies the store's file into a checkout that has none, and records its base", async () => {
		const repo = makeRepo();
		seedStore(repo, "A=1\n");
		const report = await sync(repo);
		expect(readLocal(repo)).toBe("A=1\n");
		expect(readBase(repo)).toBe(hash("A=1\n"));
		expect(report).toEqual({
			repoKey: KEY,
			files: [{ path: ENV, state: "in-sync", machine: false }],
		});
		expect(statSync(join(repo.root, ENV)).mode & 0o777).toBe(0o600);
	});

	it("copies the template when nobody has the file, without storing it", async () => {
		const repo = makeRepo();
		writeFileSync(join(repo.root, ".env.example"), "A=\n");
		const specs = spec(ENV, { template: ".env.example" });
		await sync(repo, specs);
		expect(readLocal(repo)).toBe("A=\n");
		expect(readManifest(repo.store).kind).toBe("absent");
		expect(readBase(repo)).toBeUndefined();

		// Filled in before the next command: that is what gets stored.
		writeLocal(repo, "A=filled\n");
		await sync(repo, specs);
		expect(readStore(repo)).toBe("A=filled\n");
	});

	it("never stores a template copy nobody filled in", async () => {
		const repo = makeRepo();
		writeFileSync(join(repo.root, ".env.example"), "A=\n");
		const specs = spec(ENV, { template: ".env.example" });
		await sync(repo, specs);

		const report = await sync(repo, specs);

		expect(readManifest(repo.store).kind).toBe("absent");
		expect(report.files[0]?.state).toBe("missing");
	});

	it("replaces an unfilled template copy with the store's", async () => {
		const repo = makeRepo();
		writeFileSync(join(repo.root, ".env.example"), "A=\n");
		const specs = spec(ENV, { template: ".env.example" });
		await sync(repo, specs);
		seedStore(repo, "A=filled\n");

		const report = await sync(repo, specs);

		expect(readLocal(repo)).toBe("A=filled\n");
		expect(readBase(repo)).toBe(hash("A=filled\n"));
		expect(report.files[0]?.state).toBe("in-sync");
	});

	it("forgets only the file whose recorded base is damaged", async () => {
		const repo = makeRepo();
		const other = ".env.other";
		const specs = [...spec(), ...spec(other)];
		seedStore(repo, "A=1\n");
		seedStore(repo, "B=1\n", other);
		await sync(repo, specs);

		const statePath = join(repo.root, ".buncargo", "files.json");
		const state = JSON.parse(readFileSync(statePath, "utf8"));
		state.files[other] = { base: null };
		writeFileSync(statePath, JSON.stringify(state));
		seedStore(repo, "A=2\n");
		await sync(repo, specs);

		// Untouched here, so it still follows the store.
		expect(readLocal(repo)).toBe("A=2\n");
	});

	it("leaves a file nobody has missing and writes nothing", async () => {
		const repo = makeRepo();
		const report = await sync(repo);
		expect(report.files[0]?.state).toBe("missing");
		expect(existsSync(repo.store)).toBe(false);
		expect(existsSync(join(repo.root, ".buncargo"))).toBe(false);
	});

	it("adopts a checkout's file into an empty store", async () => {
		const repo = makeRepo();
		writeLocal(repo, "A=1\n");
		await sync(repo);
		expect(readStore(repo)).toBe("A=1\n");
		expect(readBase(repo)).toBe(hash("A=1\n"));
		expect(statSync(join(repo.store, "manifest.json")).mode & 0o777).toBe(
			0o600,
		);
	});

	it("never adopts a checkout's copy over a store entry whose data is torn", async () => {
		const repo = makeRepo();
		writeLocal(repo, "A=old\n");
		seedStore(repo, "A=new\n");
		tearStoreData(repo);

		const report = await sync(repo);

		expect(report.files[0]?.state).toBe("local-edits");
		expect(readStore(repo)).toBe("A=ne");
		expect(readStoreManifest(repo.store)?.files[ENV]?.sha256).toBe(
			hash("A=new\n"),
		);
	});

	it("waits for a torn store copy instead of copying it, naming the fix", async () => {
		const repo = makeRepo();
		seedStore(repo, "A=old\n");
		await sync(repo);
		seedStore(repo, "A=new\n");
		tearStoreData(repo);
		lines.length = 0;

		const report = await sync(repo);

		expect(readLocal(repo)).toBe("A=old\n");
		expect(report.files[0]?.state).toBe("store-newer");
		expect(lines.join("\n")).toContain(`buncargo files save ${ENV}`);
	});

	it("records the base of a copy that already matches the store", async () => {
		const repo = makeRepo();
		writeLocal(repo, "A=1\n");
		seedStore(repo, "A=1\n");
		await sync(repo);
		expect(readBase(repo)).toBe(hash("A=1\n"));
	});

	it("updates an untouched copy when the store changed, naming only the file", async () => {
		const repo = makeRepo();
		seedStore(repo, "SECRET=old\n");
		await sync(repo);
		seedStore(repo, "SECRET=new\n");
		lines.length = 0;
		await sync(repo);
		expect(readLocal(repo)).toBe("SECRET=new\n");
		expect(readBase(repo)).toBe(hash("SECRET=new\n"));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain(`Updated ${ENV} from the file store`);
		expect(lines.join("")).not.toContain("new");
	});

	it("leaves a conflict and warns with the fix", async () => {
		const repo = makeRepo();
		seedStore(repo, "A=1\n");
		await sync(repo);
		writeLocal(repo, "A=mine\n");
		seedStore(repo, "A=theirs\n");
		const report = await sync(repo);
		expect(readLocal(repo)).toBe("A=mine\n");
		expect(report.files[0]).toMatchObject({
			state: "conflict",
			mergeable: true,
		});
		const warning = lines.join("\n");
		expect(warning).toContain(`buncargo files merge ${ENV}`);
		expect(warning).toContain(`buncargo files save ${ENV}`);
		expect(warning).toContain(`buncargo files pull --force ${ENV}`);
		expect(warning).not.toContain("mine");

		// Not dotenv: merge cannot apply, so it is not offered.
		lines.length = 0;
		writeLocal(repo, '{"a": "mine"}\n');
		const json = await sync(repo);
		expect(json.files[0]).toMatchObject({
			state: "conflict",
			mergeable: false,
		});
		expect(lines.join("\n")).not.toContain("files merge");
		expect(lines.join("\n")).toContain(`buncargo files save ${ENV}`);
	});

	it("backs local edits up before --force replaces them", async () => {
		const repo = makeRepo();
		seedStore(repo, "A=1\n");
		await sync(repo);
		writeLocal(repo, "A=mine\n");
		seedStore(repo, "A=theirs\n");
		const report = await sync(repo, spec(), { force: true });
		expect(readLocal(repo)).toBe("A=theirs\n");
		expect(report.files[0]?.state).toBe("in-sync");
		expect(readBackup(repo)).toBe("A=mine\n");
	});

	it("only syncs in CI when a store exists", async () => {
		const repo = makeRepo();
		writeLocal(repo, "A=1\n");
		await sync(repo, spec(), { ci: true });
		expect(existsSync(repo.store)).toBe(false);

		rmSync(join(repo.root, ENV));
		seedStore(repo, "A=store\n");
		await sync(repo, spec(), { ci: true });
		expect(readLocal(repo)).toBe("A=store\n");
	});

	it("leaves a store with an unknown version alone", async () => {
		const repo = makeRepo();
		mkdirSync(repo.store, { recursive: true });
		writeFileSync(
			join(repo.store, "manifest.json"),
			'{"version":2,"files":{}}',
		);
		writeLocal(repo, "A=1\n");
		await expect(sync(repo)).rejects.toThrow("version 2");
		expect(readFileSync(join(repo.store, "manifest.json"), "utf8")).toBe(
			'{"version":2,"files":{}}',
		);
	});
});

describe("refusals", () => {
	it("distinguishes a missing git executable from a negative answer with tracing", () => {
		const { root } = makeRepo();
		const missing = withEnv({ PATH: tempDir("no-git-") }, () =>
			gitignoreRefusals(root, [ENV]),
		);
		const checked = withEnv({ GIT_TRACE: "1" }, () =>
			gitignoreRefusals(root, ["config.env"]),
		);

		expect(missing.get(ENV)).toBe("could not be checked against .gitignore");
		expect(checked.get("config.env")).toBe("is not gitignored");
	});

	it("refuses even ignored files if git cannot check the whole batch", () => {
		const { root } = makeRepo();
		symlinkSync(".", join(root, "link"));
		const paths = [ENV, ".env.a", "link/.env", ".env.b"];
		expect([...gitignoreRefusals(root, paths)]).toEqual(
			paths.map((path) => [path, "could not be checked against .gitignore"]),
		);
	});

	it("refuses a file git does not ignore", async () => {
		const repo = makeRepo();
		writeLocal(repo, "A=1\n", "config.env");
		const report = await sync(repo, spec("config.env"));
		expect(readManifest(repo.store).kind).toBe("absent");
		expect(report.files[0]?.refusal).toBe("is not gitignored");
		expect(lines.join("\n")).toContain(
			"`buncargo setup` adds it to .gitignore",
		);
	});

	it("refuses a tracked file", async () => {
		const repo = makeRepo();
		writeLocal(repo, "A=1\n", ".env.tracked");
		git(repo.root, "add", "-f", ".env.tracked");
		const report = await sync(repo, spec(".env.tracked"));
		expect(readManifest(repo.store).kind).toBe("absent");
		expect(report.files[0]?.refusal).toBe("is tracked by git");
	});

	it("refuses a symlink", async () => {
		const repo = makeRepo();
		writeFileSync(join(repo.dir, "elsewhere"), "A=1\n");
		symlinkSync(join(repo.dir, "elsewhere"), join(repo.root, ENV));
		seedStore(repo, "A=store\n");
		const report = await sync(repo);
		expect(report.files[0]?.refusal).toBe("is a symlink");
		expect(readFileSync(join(repo.dir, "elsewhere"), "utf8")).toBe("A=1\n");
	});

	it("refuses a path that leaves the checkout through a symlinked directory", async () => {
		const repo = makeRepo();
		mkdirSync(join(repo.dir, "outside"));
		mkdirSync(join(repo.root, "apps"));
		symlinkSync(join(repo.dir, "outside"), join(repo.root, "apps", "linked"));
		seedStore(repo, "A=1\n", "apps/linked/.env");
		const report = await sync(repo, spec("apps/linked/.env"));
		expect(report.files[0]?.refusal).toContain("outside the checkout");
		expect(existsSync(join(repo.dir, "outside", ".env"))).toBe(false);
	});

	it("refuses a file over 1 MiB", async () => {
		const repo = makeRepo();
		writeLocal(repo, "A".repeat(MAX_FILE_BYTES + 1));
		const report = await sync(repo);
		expect(report.files[0]?.refusal).toBe("is larger than 1 MiB");
		expect(readManifest(repo.store).kind).toBe("absent");
	});

	it("refuses config paths outside the checkout", () => {
		expect(
			checkoutFileErrors([
				"../x",
				"/etc/hosts",
				"a\\b",
				"a//b",
				"./a",
				".env",
				".env",
			]),
		).toEqual([
			'options.checkoutFiles.0 "../x" must stay inside the checkout',
			'options.checkoutFiles.1 "/etc/hosts" must be relative to the checkout root',
			'options.checkoutFiles.2 "a\\b" must use / as the separator',
			'options.checkoutFiles.3 "a//b" must not contain empty or . segments',
			'options.checkoutFiles.4 "./a" must not contain empty or . segments',
			'options.checkoutFiles.6 ".env" is listed twice',
		]);
		expect(
			declaredCheckoutFiles([
				".env",
				{ path: "b/.env", template: "b/.env.example" },
			]),
		).toEqual([
			{ path: ".env", machine: false },
			{ path: "b/.env", template: "b/.env.example", machine: false },
		]);
	});

	it("reports every refusal when inspecting", () => {
		const repo = makeRepo();
		const report = inspectCheckoutFiles(repo.root, [
			...spec(),
			...spec("config.env"),
		]);
		expect(report.files.map((file) => file.refusal)).toEqual([
			undefined,
			"is not gitignored",
		]);
	});
});

describe("saveCheckoutFiles", () => {
	it("promotes local edits so other checkouts pick them up", async () => {
		const repo = makeRepo();
		seedStore(repo, "A=1\n");
		await sync(repo);
		writeLocal(repo, "A=2\n");
		const { failed } = await saveCheckoutFiles(repo.root, spec(), []);
		expect(failed).toEqual([]);
		expect(readStore(repo)).toBe("A=2\n");
		expect(readBase(repo)).toBe(hash("A=2\n"));
	});

	it("fails for a file the checkout does not have", async () => {
		const repo = makeRepo();
		const { failed } = await saveCheckoutFiles(repo.root, spec(), []);
		expect(failed).toEqual([ENV]);
	});
});

describe("mergeCheckoutFile", () => {
	const merge = (repo: Repo, take = new Map<string, "checkout" | "store">()) =>
		mergeCheckoutFile(repo.root, spec(), ENV, { take });

	/** Synced at `base`, then edited in the checkout and in the store. */
	async function diverged(base: string, mine: string, theirs: string) {
		const repo = makeRepo();
		seedStore(repo, base);
		await sync(repo);
		writeLocal(repo, mine);
		seedStore(repo, theirs);
		return repo;
	}

	const answer = (repo: Repo, inputs: string, side: "checkout" | "store") =>
		mergeCheckoutFile(repo.root, spec(), ENV, {
			take: new Map(),
			answered: { take: new Map([["A", side]]), inputs },
		});

	it("applies answers to the copies they were given for", async () => {
		const repo = await diverged("A=1\n", "A=mine\n", "A=theirs\n");
		const { inputs } = await merge(repo);

		const result = await answer(repo, inputs, "store");

		expect(result).toMatchObject({ conflicts: [], merged: true });
		expect(readLocal(repo)).toBe("A=theirs\n");
	});

	it("drops answers when a copy changed while they were asked for", async () => {
		const repo = await diverged("A=1\n", "A=mine\n", "A=theirs\n");
		const { inputs } = await merge(repo);
		seedStore(repo, "A=newer\n");

		const result = await answer(repo, inputs, "store");

		expect(result).toMatchObject({ conflicts: ["A"], merged: false });
		expect(result.inputs).not.toBe(inputs);
		expect(readLocal(repo)).toBe("A=mine\n");
	});

	it("merges both sides' changes from the last synced copy into the checkout and the store", async () => {
		const repo = await diverged(
			"A=1\nB=1\n",
			"A=mine\nB=1\nLOCAL=1\n",
			"A=1\nB=theirs\n",
		);
		const result = await merge(repo);
		expect(result).toMatchObject({ conflicts: [], merged: true, base: true });
		expect(readLocal(repo)).toBe("A=mine\nB=theirs\nLOCAL=1\n");
		expect(readStore(repo)).toBe("A=mine\nB=theirs\nLOCAL=1\n");
		expect(readBase(repo)).toBe(hash("A=mine\nB=theirs\nLOCAL=1\n"));
		expect(readBackup(repo)).toBe("A=mine\nB=1\nLOCAL=1\n");
		expect((await sync(repo)).files[0]?.state).toBe("in-sync");
	});

	it("writes nothing while a key changed on both sides is unresolved, and names only the key", async () => {
		const repo = await diverged("A=1\n", "A=mine\n", "A=theirs\n");
		const result = await merge(repo);
		expect(result).toMatchObject({
			conflicts: ["A"],
			merged: false,
			base: true,
		});
		expect(readBackup(repo)).toBeUndefined();
		expect(readLocal(repo)).toBe("A=mine\n");
		expect(readStore(repo)).toBe("A=theirs\n");
		expect(lines.join("\n")).not.toMatch(/mine|theirs/);

		await merge(repo, new Map([["A", "store"]]));
		expect(readLocal(repo)).toBe("A=theirs\n");
	});

	it("records base copies for checkouts synced before they existed", async () => {
		const repo = await diverged("A=1\n", "A=1\n", "A=1\n");
		rmSync(join(repo.root, ".buncargo", "files-base"), { recursive: true });
		writeLocal(repo, "A=1\nMINE=1\n");
		seedStore(repo, "A=2\n");
		// The store no longer has the base, and the checkout changed: lost.
		await sync(repo);
		expect((await merge(repo, new Map([["A", "store"]]))).base).toBe(false);

		const fresh = await diverged("A=1\n", "A=1\n", "A=1\n");
		rmSync(join(fresh.root, ".buncargo", "files-base"), { recursive: true });
		await sync(fresh);
		writeLocal(fresh, "A=1\nMINE=1\n");
		seedStore(fresh, "B=1\n");
		const result = await merge(fresh);
		expect(result.base).toBe(true);
		// A was removed in the store and untouched here, so it goes.
		expect(readLocal(fresh)).toBe("B=1\nMINE=1\n");
	});

	it("repairs a base copy whose hash is not the recorded base", async () => {
		const repo = await diverged("A=1\n", "A=1\n", "A=1\n");
		// A crash between writing the base copy and files.json leaves one stale.
		writeFileSync(join(repo.root, ".buncargo", "files-base", ENV), "A=0\n");
		await sync(repo);
		writeLocal(repo, "A=1\nMINE=1\n");
		seedStore(repo, "B=1\n");
		const result = await merge(repo);
		expect(result.base).toBe(true);
		expect(readLocal(repo)).toBe("B=1\nMINE=1\n");
	});

	it("refuses a file that is not dotenv, naming the alternatives", async () => {
		const repo = await diverged("{}\n", '{"a": 1}\n', '{"b": 2}\n');
		await expect(merge(repo)).rejects.toThrow(
			`only dotenv files merge key by key`,
		);
		expect(readLocal(repo)).toBe('{"a": 1}\n');
	});
});

describe("dotenvKeyDiff", () => {
	it("names keys, never values", () => {
		expect(
			dotenvKeyDiff(
				Buffer.from("A=1\nB=2\nC=3\n"),
				Buffer.from("A=1\nB=changed\nD=4\n"),
			),
		).toEqual({ added: ["C"], removed: ["D"], changed: ["B"] });
	});
});

describe("syncConfiguredCheckoutFiles", () => {
	// The store is read from HOME, on a developer's machine rather than CI's.
	useEnv(NOT_CI);

	it("copies a required envFiles entry before it is read", async () => {
		const repo = makeRepo();
		seedStore(repo, "A=1\n");
		await syncConfiguredCheckoutFiles(repo.root, {
			options: { envFiles: [ENV], checkoutFiles: [ENV] },
		});
		expect(readLocal(repo)).toBe("A=1\n");
	});

	it("names the fix when a required envFiles entry is still missing", async () => {
		const repo = makeRepo();
		await expect(
			syncConfiguredCheckoutFiles(repo.root, {
				options: { envFiles: [ENV], checkoutFiles: [ENV] },
			}),
		).rejects.toThrow(`buncargo files save ${ENV}`);
	});

	it("lets an optional envFiles entry stay missing", async () => {
		const repo = makeRepo();
		await syncConfiguredCheckoutFiles(repo.root, {
			options: {
				envFiles: [{ path: ENV, optional: true }],
				checkoutFiles: [ENV],
			},
		});
		expect(readLocal(repo)).toBeUndefined();
	});
});
