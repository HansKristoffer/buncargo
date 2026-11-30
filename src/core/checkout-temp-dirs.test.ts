import { afterEach, describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { checkoutPresence } from "./checkout-presence";
import {
	type CheckoutTempDir,
	cleanCheckoutTempDirs,
	decideTempDir,
	readCheckoutTempDirs,
	registerCheckoutTempDir,
	removeCheckoutTempDir,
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
				exists: true,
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
				exists: true,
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
				exists: true,
				checkoutPresence: deleted,
				liveRoot: () => true,
				inUse: undefined,
			}).kind,
		).toBe("keep");
		expect(
			decideTempDir({
				dir: dir(),
				exists: true,
				checkoutPresence: deleted,
				liveRoot: () => false,
				inUse: "hub.json names live pid 1",
			}),
		).toEqual({ kind: "keep", reason: "hub.json names live pid 1" });
	});

	it("only forgets a folder already gone", () => {
		expect(
			decideTempDir({
				dir: dir(),
				exists: false,
				checkoutPresence: deleted,
				liveRoot: () => false,
				inUse: undefined,
			}).kind,
		).toBe("forget");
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
			}),
		).toBe("hub-demo.json names live pid 42");
		expect(
			await tempDirInUse(dir({ path, pidFiles: ["hub-*.json"] }), {
				isAlive: () => false,
			}),
		).toBeUndefined();
		expect(
			await tempDirInUse(dir({ path }), { isAlive: alive }),
		).toBeUndefined();
	});

	it("counts a socket that accepts a connection, not a stale one", async () => {
		const path = scratch();
		const live = join(path, "fire_emu_live.sock");
		const server = createServer();
		servers.push(server);
		await new Promise<void>((done) => server.listen(live, done));

		expect(await tempDirInUse(dir({ path }), { isAlive: () => false })).toBe(
			"fire_emu_live.sock is listening",
		);

		await new Promise<void>((done) => server.close(() => done()));
		servers.pop();
		// Closing a listener unlinks its socket; a crashed suite leaves one.
		expect(
			await tempDirInUse(dir({ path }), { isAlive: () => false }),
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
		expect(() => removeCheckoutTempDir(homedir())).toThrow(/holds|refusing/);
		writeFileSync(join(base, "bcfb-file0000"), "");
		expect(() =>
			removeCheckoutTempDir(join(base, "bcfb-file0000"), [], [base]),
		).toThrow(/not a directory/);
		expect(existsSync(checkout)).toBe(true);
	});

	it("refuses a path that cannot be a temp folder", () => {
		expect(() => removeCheckoutTempDir("/")).toThrow(/refusing/);
		expect(() => removeCheckoutTempDir("/tmp")).toThrow(/refusing/);
		expect(() => removeCheckoutTempDir("relative/bcfb-1")).toThrow(/refusing/);
	});

	// A corrupt or hand-edited record must never name a folder elsewhere.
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

describe("registry and cleanCheckoutTempDirs", () => {
	it("registers once, adds a colliding checkout, and cleans only deleted ones", async () => {
		const base = scratch();
		const live = join(base, "live-checkout");
		mkdirSync(live);
		const gone = join(base, "gone-checkout");
		const goneDir = join(base, "bcfb-aaaaaaaa");
		const liveDir = join(base, "bcfb-bbbbbbbb");
		const missingDir = join(base, "bcfb-cccccccc");
		mkdirSync(goneDir);
		mkdirSync(liveDir);

		await registerCheckoutTempDir({
			path: goneDir,
			root: gone,
			owner: "firebase",
		});
		await registerCheckoutTempDir({
			path: goneDir,
			root: gone,
			owner: "firebase",
		});
		await registerCheckoutTempDir({
			path: liveDir,
			root: live,
			owner: "firebase",
		});
		await registerCheckoutTempDir({
			path: missingDir,
			root: gone,
			owner: "firebase",
		});
		expect(
			readCheckoutTempDirs().find((d) => d.path === goneDir)?.roots,
		).toEqual([gone]);

		// A live checkout's worker socket: never connected to.
		const server = createServer();
		servers.push(server);
		await new Promise<void>((done) =>
			server.listen(join(liveDir, "fire_emu_1.sock"), done),
		);
		const probed: string[] = [];
		const options = {
			tempParents: [base],
			checkoutPresence,
			liveRoot: () => false,
			probes: {
				isAlive: () => false,
				listening: async (path: string) => {
					probed.push(path);
					return true;
				},
			},
		};
		const preview = await cleanCheckoutTempDirs({ ...options, dryRun: true });
		expect(preview).toEqual([
			{
				path: goneDir,
				owner: "firebase",
				root: gone,
				reason: "checkout deleted",
				removed: false,
			},
		]);
		expect(existsSync(goneDir)).toBe(true);
		expect(readCheckoutTempDirs()).toHaveLength(3);

		const done = await cleanCheckoutTempDirs({ ...options, dryRun: false });
		expect(done.map((item) => [item.path, item.removed])).toEqual([
			[goneDir, true],
		]);
		expect(existsSync(goneDir)).toBe(false);
		expect(existsSync(liveDir)).toBe(true);
		expect(readCheckoutTempDirs().map((d) => d.path)).toEqual([liveDir]);
		expect(probed).toEqual([]);
	});

	it("keeps a deleted checkout's folder while its run is live", async () => {
		const base = scratch();
		const folder = join(base, "bcfb-dddddddd");
		mkdirSync(folder);
		const gone = join(base, "gone");
		await registerCheckoutTempDir({
			path: folder,
			root: gone,
			owner: "firebase",
		});

		const items = await cleanCheckoutTempDirs({
			tempParents: [base],
			dryRun: false,
			checkoutPresence,
			liveRoot: (root) => root === gone,
			probes: { isAlive: () => false },
		});

		expect(items).toEqual([]);
		expect(existsSync(folder)).toBe(true);
	});
});
