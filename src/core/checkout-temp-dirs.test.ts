import { afterEach, describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkoutPresence } from "./checkout-presence";
import {
	type CheckoutTempDir,
	cleanCheckoutTempDirs,
	decideTempDir,
	findCheckoutTempDirs,
	markCheckoutTempDir,
	removeCheckoutTempDir,
	socketListening,
	tempDirInUse,
} from "./checkout-temp-dirs";
import { removeTempDir, useTempHome } from "./test-env.testing";

useTempHome();

const made: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
	await Promise.all(
		servers
			.splice(0)
			.map((server) => new Promise<void>((done) => server.close(() => done()))),
	);
	for (const dir of made.splice(0)) removeTempDir(dir);
});

function scratch(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "bc-tempdirs-")));
	made.push(dir);
	return dir;
}

function dir(overrides: Partial<CheckoutTempDir> = {}): CheckoutTempDir {
	return {
		path: "/tmp/bcfb-00000000",
		owner: "firebase",
		roots: ["/work/gone"],
		...overrides,
	};
}

const deleted = () => "deleted" as const;

describe("decideTempDir", () => {
	it("removes a folder whose checkouts are all deleted and unused", () => {
		expect(
			decideTempDir({
				dir: dir(),
				checkoutPresence: deleted,
				liveRoot: () => false,
				inUse: undefined,
			}),
		).toEqual({
			kind: "remove",
			root: "/work/gone",
			reason: "checkout deleted",
		});
	});

	it("keeps it while any checkout exists or cannot be read", () => {
		for (const presence of ["present", "unknown"] as const) {
			const verdict = decideTempDir({
				dir: dir({ roots: ["/work/gone", "/work/other"] }),
				checkoutPresence: (root) =>
					root === "/work/other" ? presence : "deleted",
				liveRoot: () => false,
				inUse: undefined,
			});
			expect(verdict).toEqual({ kind: "keep", reason: "/work/other exists" });
		}
	});

	it("keeps it while a run of the checkout is live, or something in it is in use", () => {
		expect(
			decideTempDir({
				dir: dir(),
				checkoutPresence: deleted,
				liveRoot: () => true,
				inUse: undefined,
			}).kind,
		).toBe("keep");
		expect(
			decideTempDir({
				dir: dir(),
				checkoutPresence: deleted,
				liveRoot: () => false,
				inUse: "hub.json names live pid 1",
			}),
		).toEqual({ kind: "keep", reason: "hub.json names live pid 1" });
	});

	it("keeps a folder whose marker names no checkout", () => {
		expect(
			decideTempDir({
				dir: dir({ roots: [] }),
				checkoutPresence: deleted,
				liveRoot: () => false,
				inUse: undefined,
			}),
		).toEqual({ kind: "keep", reason: "its marker names no checkout" });
	});
});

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
		).toBe("hub-demo.json names live pid 42");
		expect(
			await tempDirInUse(dir({ path, pidFiles: ["hub-*.json"] }), {
				isAlive: () => false,
				listening: socketListening,
			}),
		).toBeUndefined();
		expect(
			await tempDirInUse(dir({ path }), {
				isAlive: alive,
				listening: socketListening,
			}),
		).toBeUndefined();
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
		).toBe("fire_emu_live.sock is listening");

		await new Promise<void>((done) => server.close(() => done()));
		servers.pop();
		// Closing a listener unlinks its socket; a crashed suite leaves one.
		expect(
			await tempDirInUse(dir({ path }), {
				isAlive: () => false,
				listening: socketListening,
			}),
		).toBeUndefined();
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
		).toBeUndefined();
		expect(most).toBe(3);
	});
});

describe("cleanCheckoutTempDirs", () => {
	it("cleans only deleted checkouts' folders, reading runs once and probing no live one", async () => {
		const base = scratch();
		const live = join(base, "live-checkout");
		mkdirSync(live);
		const gone = join(base, "gone-checkout");
		const goneDirs = [join(base, "bcfb-aaaaaaaa"), join(base, "bcfb-cccccccc")];
		const liveDir = join(base, "bcfb-bbbbbbbb");
		for (const [path, root] of [
			[goneDirs[0], gone],
			[goneDirs[1], gone],
			[liveDir, live],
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
				return () => false;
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
		expect(probed).toEqual([]);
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

	it("keeps a deleted checkout's folder while its run is live", async () => {
		const base = scratch();
		const folder = join(base, "bcfb-dddddddd");
		mkdirSync(folder);
		const gone = join(base, "gone");
		markCheckoutTempDir({
			path: folder,
			root: gone,
			owner: "firebase",
			pidFiles: [],
		});

		const items = await cleanCheckoutTempDirs({
			tempParents: [base],
			dryRun: false,
			checkoutPresence,
			liveRoot: async () => (root) => root === gone,
			probes: { isAlive: () => false, listening: socketListening },
		});

		expect(items).toEqual([]);
		expect(existsSync(folder)).toBe(true);
	});
});
