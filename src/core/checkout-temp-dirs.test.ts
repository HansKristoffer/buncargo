import { afterEach, describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { type CheckoutPresence, checkoutPresence } from "./checkout-presence";
import {
	type CheckoutTempDir,
	cleanCheckoutTempDirs,
	findCheckoutTempDirs,
	markCheckoutTempDir,
	removeCheckoutTempDir,
	socketListening,
	tempDirInUse,
} from "./checkout-temp-dirs";
import { useTempDirs, useTempHome } from "./test-env.testing";

useTempHome();

const servers: Server[] = [];

afterEach(async () => {
	await Promise.all(
		servers
			.splice(0)
			.map((server) => new Promise<void>((done) => server.close(() => done()))),
	);
});
// Registered after the servers' cleanup, so their sockets close before their dirs go.
const tempDir = useTempDirs();

const scratch = () => tempDir("bc-tempdirs-");

function dir(overrides: Partial<CheckoutTempDir> = {}): CheckoutTempDir {
	return {
		path: "/tmp/bcfb-00000000",
		owner: "firebase",
		roots: ["/work/gone"],
		...overrides,
	};
}

describe("tempDirInUse", () => {
	it("reads a live pid only from registered pid files", async () => {
		const path = scratch();
		writeFileSync(join(path, "hub-demo.json"), JSON.stringify({ pid: 42 }));
		writeFileSync(join(path, "other.json"), JSON.stringify({ pid: 43 }));
		const alive = (pid: number) => pid === 42 || pid === 43;

		expect(
			await tempDirInUse(dir({ path, pidFiles: ["hub-*.json"] }), {
				isAlive: alive,
				listening: socketListening,
			}),
		).toBe(true);
		expect(
			await tempDirInUse(dir({ path, pidFiles: ["hub-*.json"] }), {
				isAlive: () => false,
				listening: socketListening,
			}),
		).toBe(false);
		expect(
			await tempDirInUse(dir({ path }), {
				isAlive: alive,
				listening: socketListening,
			}),
		).toBe(false);
	});

	it("counts a socket that accepts a connection, not a stale one", async () => {
		const path = scratch();
		const live = join(path, "fire_emu_live.sock");
		const server = createServer();
		servers.push(server);
		await new Promise<void>((done) => server.listen(live, done));

		expect(
			await tempDirInUse(dir({ path }), {
				isAlive: () => false,
				listening: socketListening,
			}),
		).toBe(true);

		await new Promise<void>((done) => server.close(() => done()));
		servers.pop();
		// Closing a listener unlinks its socket; a crashed suite leaves one.
		expect(
			await tempDirInUse(dir({ path }), {
				isAlive: () => false,
				listening: socketListening,
			}),
		).toBe(false);
	});
});

describe("removeCheckoutTempDir", () => {
	it("removes the link to the checkout, never what it points at", () => {
		const base = scratch();
		const checkout = join(base, "checkout");
		mkdirSync(checkout);
		writeFileSync(join(checkout, "keep.txt"), "data");
		const folder = join(base, "bcfb-12345678");
		mkdirSync(join(folder, "gcloud"), { recursive: true });
		symlinkSync(checkout, join(folder, "project"), "dir");

		removeCheckoutTempDir(folder, [], [base]);

		expect(existsSync(folder)).toBe(false);
		expect(readFileSync(join(checkout, "keep.txt"), "utf8")).toBe("data");
	});

	it("refuses a folder holding a checkout it served, the home directory, or a file", () => {
		const base = scratch();
		const checkout = join(base, "checkouts", "app-checkout");
		mkdirSync(checkout, { recursive: true });
		expect(() =>
			removeCheckoutTempDir(join(base, "checkouts"), [checkout], [base]),
		).toThrow(/holds/);
		const dotted = join(base, "checkouts", "..app");
		mkdirSync(dotted);
		expect(() =>
			removeCheckoutTempDir(join(base, "checkouts"), [dotted], [base]),
		).toThrow(/holds/);
		expect(() =>
			removeCheckoutTempDir(checkout, [checkout], [join(base, "checkouts")]),
		).toThrow(/holds/);
		expect(() =>
			removeCheckoutTempDir(homedir(), [], [dirname(homedir())]),
		).toThrow(/holds|refusing/);
		writeFileSync(join(base, "bcfb-file0000"), "");
		expect(() =>
			removeCheckoutTempDir(join(base, "bcfb-file0000"), [], [base]),
		).toThrow(/not a directory/);
		expect(existsSync(checkout)).toBe(true);
	});

	it("refuses a path that cannot be a temp folder", () => {
		const parents = ["/", "/tmp"];
		expect(() => removeCheckoutTempDir("/", [], parents)).toThrow(/refusing/);
		expect(() => removeCheckoutTempDir("/tmp", [], parents)).toThrow(
			/refusing/,
		);
		expect(() => removeCheckoutTempDir("relative/bcfb-1", [], parents)).toThrow(
			/refusing/,
		);
	});

	// A hand-written marker must never take a folder elsewhere.
	it("refuses a folder outside the system temp folders", () => {
		const base = scratch();
		const folder = join(base, "nested", "projects-old");
		mkdirSync(folder, { recursive: true });
		expect(() => removeCheckoutTempDir(folder, [], [base])).toThrow(
			/not directly in a system temp folder/,
		);
		expect(existsSync(folder)).toBe(true);
	});
});

describe("markCheckoutTempDir and findCheckoutTempDirs", () => {
	it("marks once, adds a colliding checkout, and finds only marked folders", () => {
		const base = scratch();
		const folder = join(base, "bcfb-aaaaaaaa");
		mkdirSync(folder);
		mkdirSync(join(base, "unmarked"));
		// A link to a marked folder is not one: it is found by its own name.
		symlinkSync(folder, join(base, "bcfb-link0000"), "dir");
		const mark = (root: string) =>
			markCheckoutTempDir({
				path: folder,
				root,
				owner: "firebase",
				pidFiles: ["hub-*.json"],
			});

		mark("/work/a");
		const marker = join(folder, ".buncargo-owner.json");
		const written = statSync(marker).mtimeMs;
		mark("/work/a");
		expect(statSync(marker).mtimeMs).toBe(written);
		mark("/work/b");

		expect(findCheckoutTempDirs([base, base])).toEqual([
			{
				path: folder,
				owner: "firebase",
				roots: ["/work/a", "/work/b"],
				pidFiles: ["hub-*.json"],
			},
		]);
	});

	it("skips a marker that is a link or too large to be one", () => {
		const base = scratch();
		const real = join(base, "bcfb-real0000");
		mkdirSync(real);
		markCheckoutTempDir({
			path: real,
			root: "/work/a",
			owner: "firebase",
			pidFiles: [],
		});
		const linked = join(base, "bcfb-link0001");
		mkdirSync(linked);
		symlinkSync(
			join(real, ".buncargo-owner.json"),
			join(linked, ".buncargo-owner.json"),
		);
		const large = join(base, "bcfb-large000");
		mkdirSync(large);
		writeFileSync(
			join(large, ".buncargo-owner.json"),
			JSON.stringify({
				owner: "firebase",
				roots: ["/work/a"],
				padding: "x".repeat(70 * 1024),
			}),
		);

		expect(findCheckoutTempDirs([base]).map((dir) => dir.path)).toEqual([real]);
	});

	it("never throws when the folder cannot take a marker", () => {
		const base = scratch();
		expect(() =>
			markCheckoutTempDir({
				path: join(base, "missing", "bcfb-00000000"),
				root: "/work/a",
				owner: "firebase",
				pidFiles: [],
			}),
		).not.toThrow();
	});
});

describe("tempDirInUse probes", () => {
	it("asks every socket at once", async () => {
		const path = scratch();
		const sockets = ["a.sock", "b.sock", "c.sock"].map((name) =>
			join(path, name),
		);
		for (const socket of sockets) {
			const server = createServer();
			servers.push(server);
			await new Promise<void>((done) => server.listen(socket, done));
		}
		let pending = 0;
		let most = 0;
		const listening = async () => {
			pending += 1;
			most = Math.max(most, pending);
			await Promise.resolve();
			pending -= 1;
			return false;
		};

		expect(
			await tempDirInUse(dir({ path }), { isAlive: () => false, listening }),
		).toBe(false);
		expect(most).toBe(3);
	});
});

describe("cleanCheckoutTempDirs", () => {
	/** A folder marked for `roots`, holding a socket, and a `gc` over its parent. */
	function folderWith(roots: string[]) {
		const base = scratch();
		const path = join(base, "bcfb-ffffffff");
		mkdirSync(path);
		const marker = { owner: "firebase", roots };
		writeFileSync(join(path, ".buncargo-owner.json"), JSON.stringify(marker));
		const server = createServer();
		servers.push(server);
		const bound = new Promise<void>((done) =>
			server.listen(join(path, "emu.sock"), done),
		);
		type Input = Parameters<typeof cleanCheckoutTempDirs>[0];
		const clean = async ({
			listening,
			...input
		}: Pick<Input, "checkoutPresence" | "liveRoot"> &
			Pick<Input["probes"], "listening">) => {
			await bound;
			return cleanCheckoutTempDirs({
				...input,
				tempParents: [base],
				dryRun: false,
				probes: { isAlive: () => false, listening },
			});
		};
		return { path, clean };
	}

	it("cleans only deleted checkouts' folders without a live run, reading runs once and probing no live one", async () => {
		const base = scratch();
		const live = join(base, "live-checkout");
		mkdirSync(live);
		const gone = join(base, "gone-checkout");
		// Deleted, but its run is still live.
		const goneRunning = join(base, "gone-running-checkout");
		const goneDirs = [join(base, "bcfb-aaaaaaaa"), join(base, "bcfb-cccccccc")];
		const liveDir = join(base, "bcfb-bbbbbbbb");
		const liveRunDir = join(base, "bcfb-dddddddd");
		for (const [path, root] of [
			[goneDirs[0], gone],
			[goneDirs[1], gone],
			[liveDir, live],
			[liveRunDir, goneRunning],
		] as const) {
			mkdirSync(path);
			markCheckoutTempDir({ path, root, owner: "firebase", pidFiles: [] });
		}

		// A live checkout's worker socket: never connected to.
		const server = createServer();
		servers.push(server);
		await new Promise<void>((done) =>
			server.listen(join(liveDir, "fire_emu_1.sock"), done),
		);
		const probed: string[] = [];
		let runReads = 0;
		const options = {
			tempParents: [base],
			checkoutPresence,
			liveRoot: async () => {
				runReads += 1;
				return (root: string) => root === goneRunning;
			},
			probes: {
				isAlive: () => false,
				listening: async (path: string) => {
					probed.push(path);
					return true;
				},
			},
		};
		const preview = await cleanCheckoutTempDirs({ ...options, dryRun: true });
		expect(preview.map((item) => [item.path, item.removed]).sort()).toEqual(
			goneDirs.map((path) => [path, false]),
		);
		expect(preview[0]).toMatchObject({
			owner: "firebase",
			root: gone,
			reason: "checkout deleted",
		});
		expect(goneDirs.every((path) => existsSync(path))).toBe(true);
		expect(runReads).toBe(1);

		const done = await cleanCheckoutTempDirs({ ...options, dryRun: false });
		expect(done.every((item) => item.removed)).toBe(true);
		expect(goneDirs.some((path) => existsSync(path))).toBe(false);
		expect(existsSync(liveDir)).toBe(true);
		expect(existsSync(liveRunDir)).toBe(true);
		expect(probed).toEqual([]);
	});

	const kept: [
		string,
		{
			roots?: string[];
			other?: CheckoutPresence;
			live?: string;
			inUse?: boolean;
		},
	][] = [
		["one of its checkouts exists", { other: "present" }],
		["one of its checkouts cannot be read", { other: "unknown" }],
		["a run of one of its checkouts is live", { live: "/work/other" }],
		["its marker names no checkout", { roots: [] }],
		["something in it is in use", { inUse: true }],
	];
	it.each(kept)("keeps a folder when %s", async (_, facts) => {
		const { roots = ["/work/gone", "/work/other"], other = "deleted" } = facts;
		const { path, clean } = folderWith(roots);

		const items = await clean({
			checkoutPresence: (root) => (root === "/work/other" ? other : "deleted"),
			liveRoot: async () => (root) => root === facts.live,
			listening: async () => facts.inUse === true,
		});

		expect(items).toEqual([]);
		expect(existsSync(path)).toBe(true);
	});

	it("keeps a folder whose checkout comes back while its sockets are asked", async () => {
		const { path, clean } = folderWith(["/work/gone"]);
		let presence: CheckoutPresence = "deleted";

		const items = await clean({
			checkoutPresence: () => presence,
			liveRoot: async () => () => false,
			listening: async () => {
				presence = "present";
				return false;
			},
		});

		expect(items).toEqual([]);
		expect(existsSync(path)).toBe(true);
	});

	it("reads no runs when no folder's checkouts are all deleted", async () => {
		const base = scratch();
		const folder = join(base, "bcfb-eeeeeeee");
		mkdirSync(folder);
		markCheckoutTempDir({
			path: folder,
			root: base,
			owner: "firebase",
			pidFiles: [],
		});

		const items = await cleanCheckoutTempDirs({
			tempParents: [base],
			dryRun: false,
			checkoutPresence,
			liveRoot: () => {
				throw new Error("runs read");
			},
			probes: { isAlive: () => false, listening: socketListening },
		});

		expect(items).toEqual([]);
	});
});
