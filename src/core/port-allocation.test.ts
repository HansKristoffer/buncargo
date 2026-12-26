import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveApps, resolveServices } from "../config/resolve";
import type { ContainerRuntimeAdapter } from "../container-runtime/types";
import {
	FULL_RANGE_BASE_PORT,
	fillPortRange,
	pinClaim,
	releasedClaim,
} from "./full-port-range.testing";
import {
	claimOffset,
	indexOffsetClaims,
	type OffsetClaim,
	offsetClaimKey,
	readAllOffsetClaims,
	readOffsetClaims,
	withOffsetClaimsLock,
} from "./offset-claims";
import {
	type AllocatePortBlockInput,
	allocatedExtraPorts,
	allocatePortBlock,
	type BlockCandidate,
	buildPortMap,
	chooseBlock,
	computeBaseOffset,
	computeBaseSlab,
	isSlabClaim,
	maxPortOffset,
	PORT_OFFSET_STEP,
	type PortPlanInput,
	pinOffset,
	readPortPlan,
	SLAB_PORT_MIN,
	SLAB_STRIDE_BASE,
	slabStride,
} from "./port-allocation";
import type { BlockedOffset } from "./port-exhaustion";
import type { PortOwner } from "./process";
import {
	removeTempDir,
	useEnv,
	useTempDirs,
	useTempHome,
} from "./test-env.testing";

// Offset claims live in ~/.buncargo: each test starts with none.
useTempHome();
useEnv({ BUNCARGO_PORT_OFFSET: undefined });
const tempDir = useTempDirs();

/** One checkout's config, with one Postgres; a test overrides what it is about. */
const project = (root: string) => ({
	projectPrefix: "lullu",
	projectName: "lullu-a",
	root,
	services: { postgres: { port: 5432 } },
	getOwner: () => null,
});

/** A claiming run's allocation, as `dev` makes it. */
const allocate = (
	root: string,
	overrides: Partial<AllocatePortBlockInput> = {},
) => allocatePortBlock({ claim: true, ...project(root), ...overrides });

const readPlan = (root: string, overrides: Partial<PortPlanInput> = {}) =>
	readPortPlan({ ...project(root), ...overrides });

const pin = (
	root: string,
	overrides: Partial<Parameters<typeof pinOffset>[0]> & { offset: number },
) => pinOffset({ ...project(root), ...overrides });

const FOREIGN: PortOwner = {
	kind: "process",
	pids: [99999],
	command: "vite",
	cwd: "/other/project",
};

/** The Postgres container of `lullu-a`, on `runtime`. */
const ownContainer = (runtime: "docker" | "apple"): PortOwner => ({
	kind: "container",
	container: {
		id: "abc",
		name: "lullu-a-postgres-1",
		composeProject: "lullu-a",
		runtime,
	},
});
const onApple = { name: "apple" } as ContainerRuntimeAdapter;

describe("buildPortMap", () => {
	it("maps every service and app to its base port", () => {
		const services = resolveServices({
			postgres: { port: 5432 },
			redis: { port: 6379 },
		});
		const apps = resolveApps({
			api: { port: 3000, devCommand: "bun run dev" },
			web: { port: 5173, devCommand: "bun run dev:web" },
		});

		expect(buildPortMap(services, apps)).toEqual({
			postgres: 5432,
			redis: 6379,
			api: 3000,
			web: 5173,
		});
	});

	it("derives a <name>Secondary entry for secondary ports", () => {
		const services = resolveServices({
			clickhouse: { port: 8123, secondaryPort: 9000 },
		});

		expect(buildPortMap(services, undefined)).toEqual({
			clickhouse: 8123,
			clickhouseSecondary: 9000,
		});
	});

	it("returns empty object when no services or apps", () => {
		expect(buildPortMap({}, undefined)).toEqual({});
	});
});

describe("computeBaseOffset", () => {
	it("is deterministic for the same projectPrefix", () => {
		const first = computeBaseOffset({ projectPrefix: "geysier" });
		const second = computeBaseOffset({ projectPrefix: "geysier" });
		expect(first).toBe(second);
		expect(first % PORT_OFFSET_STEP).toBe(0);
		expect(first).toBeGreaterThanOrEqual(100);
	});

	it("changes when projectPrefix changes", () => {
		expect(computeBaseOffset({ projectPrefix: "alpha" })).not.toBe(
			computeBaseOffset({ projectPrefix: "beta" }),
		);
	});

	it("includes worktree only when isolation is on", () => {
		const isolated = computeBaseOffset({
			projectPrefix: "geysier",
			worktreeName: "feature-x",
			worktreeIsolation: true,
		});
		const shared = computeBaseOffset({
			projectPrefix: "geysier",
			worktreeName: "feature-x",
			worktreeIsolation: false,
		});
		const main = computeBaseOffset({ projectPrefix: "geysier" });
		expect(shared).toBe(main);
		expect(isolated).not.toBe(main);
	});
});

describe("allocatePortBlock", () => {
	const hashed = computeBaseOffset({ projectPrefix: "lullu" });
	const apps = resolveApps({
		api: { port: 3000, devCommand: "bun run dev" },
	});

	it("uses BUNCARGO_PORT_OFFSET as a hard override", () => {
		process.env.BUNCARGO_PORT_OFFSET = "250";
		const plan = allocate("/tmp/override", {
			apps,
			claim: false,
			getOwner: () => {
				throw new Error("hard override must not probe");
			},
		});
		expect(plan.offset).toBe(250);
		expect(plan.provenance).toBe("env");
		expect(plan.ports.postgres).toBe(5682);
	});

	it("reuses its own claim's block", () => {
		const root = tempDir("buncargo-ports-");
		pinClaim(root, "lullu-a", 300, [3300, 5732]);
		const plan = allocate(root, { apps });
		expect(plan.offset).toBe(300);
		expect(plan.provenance).toBe("claim");
		expect(readOffsetClaims()[root]?.offset).toBe(300);
	});

	it("reads the claim's block without probing it", () => {
		// getEnvVar reads this to answer a vite.config.ts; shifting would hand
		// it a port the running environment is not listening on.
		const root = tempDir("buncargo-readonly-");
		pinClaim(root, "lullu-a", 300, [3300, 5732]);
		const plan = readPlan(root, { apps });
		expect(plan.offset).toBe(300);
		expect(plan.provenance).toBe("claim");
		expect(plan.ports.postgres).toBe(5732);
	});

	it("shifts the whole block when a hashed port is held by a foreign owner", () => {
		const root = tempDir("buncargo-shift-");
		const plan = allocate(root, {
			apps,
			getOwner: (port) =>
				port === 5432 + hashed || port === 3000 + hashed ? FOREIGN : null,
		});
		expect(plan.offset).toBe(hashed + PORT_OFFSET_STEP);
		expect(plan.provenance).toBe("shifted");
		expect(plan.ports.postgres).toBe(5432 + hashed + PORT_OFFSET_STEP);
	});

	it("keeps the offset when the port is held by this project's own container", () => {
		// Shifting here is what made every Apple run recreate its containers:
		// a moved port changes the model, which changes the config hash.
		const root = tempDir("buncargo-own-");
		const plan = allocate(root, {
			apps,
			runtime: onApple,
			getOwner: () => ownContainer("apple"),
		});
		expect(plan.offset).toBe(hashed);
		expect(plan.ports.postgres).toBe(5432 + hashed);
	});

	it("still shifts when the holder is our container on the other runtime", () => {
		const root = tempDir("buncargo-cross-");
		const plan = allocate(root, {
			apps,
			runtime: onApple,
			getOwner: (port) =>
				port === 5432 + hashed || port === 3000 + hashed
					? ownContainer("docker")
					: null,
		});
		expect(plan.offset).toBe(hashed + PORT_OFFSET_STEP);
	});

	it("wraps around below its hashed offset when every block above it is taken", () => {
		const root = tempDir("buncargo-wrap-");
		// A prefix that hashes high, so blocks above it run out first.
		const projectPrefix = Array.from({ length: 200 }, (_, i) => `p${i}`).find(
			(prefix) => computeBaseOffset({ projectPrefix: prefix }) >= 8000,
		);
		if (!projectPrefix) throw new Error("no prefix hashes high");
		const hashed = computeBaseOffset({ projectPrefix });
		const plan = allocate(root, {
			projectPrefix,
			apps,
			getOwner: (port) => (port - 5432 >= hashed ? FOREIGN : null),
		});
		expect(plan.offset).toBe(100);
	});

	it("names a block it tried, and why, when every block is taken", () => {
		const root = tempDir("buncargo-full-");
		let message = "";
		try {
			allocate(root, {
				apps,
				runtime: onApple,
				getOwner: () => ownContainer("docker"),
			});
		} catch (error) {
			message = String(error);
		}
		expect(message).toContain(
			`every offset from 100 to ${maxPortOffset([5432])} (starting at ${hashed}) is taken.`,
		);
		expect(message).toContain(
			`at ${hashed}: port ${5432 + hashed} held by container lullu-a-postgres-1`,
		);
		// The selected backend reaches the owner's description.
		expect(message).toContain("running on Docker");
		expect(message).not.toContain("..");
	});
});

it("rejects an explicit offset that overflows a service port before any probe", () => {
	process.env.BUNCARGO_PORT_OFFSET = "1000";
	expect(() =>
		allocate("/tmp/overflow", {
			services: { db: { port: 65000 } },
			claim: false,
			getOwner: () => {
				throw new Error("unexpected probe");
			},
		}),
	).toThrow("Effective port for db is 66000");
});

it("applies the claim's offset to the ports the config has now", () => {
	const root = tempDir("buncargo-claim-edit-");
	pinClaim(root, "lullu-a", 100, [5532]);
	const plan = readPlan(root, {
		services: { postgres: { port: 6543 }, redis: { port: 6379 } },
	});
	expect(plan.ports).toEqual({ postgres: 6643, redis: 6479 });
});

it("a partial start cannot relocate the unselected claimed infrastructure", () => {
	const root = tempDir("buncargo-claim-scope-");
	pinClaim(root, "lullu-a", 100, [3100, 5532]);
	expect(() =>
		allocate(root, {
			apps: resolveApps({ marketing: { port: 3000, devCommand: false } }),
			probeNames: ["marketing"],
			getOwner: () => FOREIGN,
		}),
	).toThrow("claimed allocation: port 3100 held by process 99999");
	expect(readOffsetClaims()[root]?.offset).toBe(100);
});

describe("chooseBlock", () => {
	const block = (offset: number): BlockCandidate => ({
		offset,
		ports: [5432 + offset, 3000 + offset],
	});
	const claimed = (offset: number, ports: number[] = []): OffsetClaim => ({
		offset,
		ports,
		projectName: `holder-${offset}`,
		updatedAt: "2026-01-01T00:00:00.000Z",
		usedAt: "2026-01-01T00:00:00.000Z",
	});

	it.each<{
		name: string;
		candidates: BlockCandidate[];
		claims?: Record<string, OffsetClaim>;
		busy?: number[];
		chosen?: number;
		blocked?: Partial<BlockedOffset>[];
	}>([
		{
			name: "takes the first block when nothing is in its way",
			candidates: [block(300), block(400)],
			chosen: 300,
		},
		{
			name: "passes over a block whose offset another checkout claims, running or not",
			candidates: [block(300), block(400)],
			claims: { "/a": claimed(300) },
			chosen: 400,
		},
		{
			name: "passes over a block sharing a port with a claim at another offset",
			candidates: [block(1100), block(1200)],
			// api 3000 at 1100 is admin 4000 at 100.
			claims: { "/a": claimed(100, [4100]) },
			chosen: 1200,
		},
		{
			name: "passes over a block a process holds a port of",
			candidates: [block(300), block(400)],
			busy: [300],
			chosen: 400,
		},
		{
			name: "says why each block is taken when every one is",
			candidates: [block(300), block(400), block(64_000)],
			claims: { "/a": claimed(300), "/b": claimed(1300, [3400]) },
			busy: [400],
			blocked: [
				{
					offset: 300,
					problem: "offset 300 is claimed by /a",
					claimKeys: ["/a"],
					unusable: false,
				},
				{
					offset: 400,
					problem: "port 3400 is in the block /b claims (offset 1300)",
					claimKeys: ["/b"],
					unusable: false,
				},
				{
					offset: 64_000,
					problem: "offset 64000 puts a port above 65535",
					unusable: true,
				},
			],
		},
		{
			name: "names every claim on a block, so a reclaim frees all of them",
			candidates: [block(300)],
			claims: { "/a": claimed(300), "/b": claimed(1300, [3300]) },
			blocked: [{ offset: 300, claimKeys: ["/a", "/b"], unusable: false }],
		},
		{
			name: "marks a block a process holds as unusable, which no reclaim frees",
			candidates: [block(300)],
			busy: [300],
			blocked: [
				{ offset: 300, problem: "held at 300", claimKeys: [], unusable: true },
			],
		},
	])(
		"$name",
		({ candidates, claims = {}, busy = [], chosen, blocked = [] }) => {
			const choice = chooseBlock(
				candidates,
				indexOffsetClaims(claims),
				(offset) => (busy.includes(offset) ? `held at ${offset}` : undefined),
			);
			if (chosen !== undefined) expect(choice).toEqual({ offset: chosen });
			else
				expect(choice).toEqual({
					blocked: blocked.map((entry) => expect.objectContaining(entry)),
				});
		},
	);

	it("probes only a block no claim holds and whose ports all exist", () => {
		const probed: number[] = [];
		chooseBlock(
			[block(300), block(64_000), block(400)],
			indexOffsetClaims({ "/a": claimed(300) }),
			(offset) => {
				probed.push(offset);
				return "held";
			},
		);
		expect(probed).toEqual([400]);
	});
});

describe("offset claims", () => {
	// What the allocation warned, silenced.
	const warnings: string[] = [];
	let warn: ReturnType<typeof spyOn>;
	beforeEach(() => {
		warnings.length = 0;
		warn = spyOn(console, "warn").mockImplementation((message: unknown) => {
			warnings.push(String(message));
		});
	});
	afterEach(() => warn.mockRestore());

	const plan = (root: string, projectName = "lullu-a") =>
		allocate(root, { projectName });

	it("gives a second checkout that hashes to the same offset another block, even while the first is stopped", () => {
		const first = tempDir("buncargo-claim-a-");
		const second = tempDir("buncargo-claim-b-");
		const third = tempDir("buncargo-claim-c-");
		const a = plan(first);
		// Nothing is running: only the claim keeps the second one off it.
		const b = plan(second, "lullu-b");
		expect(b.offset).toBe(a.offset + PORT_OFFSET_STEP);
		expect(b.provenance).toBe("shifted");

		// Stable from then on, whichever starts first.
		expect(plan(second, "lullu-b").offset).toBe(b.offset);
		expect(plan(first).offset).toBe(a.offset);

		// A deleted checkout gives its offset back.
		removeTempDir(first);
		expect(plan(third, "lullu-c").offset).toBe(a.offset);
	});

	it("gives parallel suffixed environments their own offsets and keeps them, apart from dev's claim", () => {
		// Two CI runners whose project names differ but hash the same.
		const first = tempDir("buncargo-runner-1-");
		const second = tempDir("buncargo-runner-2-");
		const suffixed = (root: string, read = false) => {
			const input = {
				projectName: `lullu-${root === first ? "1" : "2"}-app-ci`,
				suffix: "ci",
			};
			return read ? readPlan(root, input) : allocate(root, input);
		};
		// Nothing is listening yet: the claim alone separates them.
		const a = suffixed(first);
		const b = suffixed(second);
		expect(b.offset).toBe(a.offset + PORT_OFFSET_STEP);

		expect(suffixed(second).offset).toBe(b.offset);
		expect(suffixed(first).offset).toBe(a.offset);
		expect(suffixed(second, true).offset).toBe(b.offset);

		const dev = plan(first);
		expect(readOffsetClaims()).toMatchObject({
			[first]: { offset: dev.offset },
			[offsetClaimKey(first, "ci")]: { offset: a.offset, root: first },
		});
	});

	it("refuses a checkout whose project name another existing checkout claims, until that one is gone", () => {
		// The main clone's example/playground and a worktree's: one name.
		const first = tempDir("buncargo-shared-a-");
		const second = tempDir("buncargo-shared-b-");
		const a = plan(first, "lullu-playground");

		expect(() => plan(second, "lullu-playground")).toThrow(
			`${second} would run under Compose project lullu-playground, which ${first} already uses`,
		);
		// Refused before it wrote anything.
		expect(Object.keys(readOffsetClaims())).toEqual([first]);

		// The holder itself, and another name, still start.
		expect(plan(first, "lullu-playground").offset).toBe(a.offset);
		expect(() => plan(second, "lullu-playground-wt")).not.toThrow();

		// A deleted checkout's claim does not block the name.
		removeTempDir(first);
		expect(() => plan(second, "lullu-playground")).not.toThrow();
	});

	it("refuses a second CI runner's stack under the same project name, under any offset", () => {
		// Self-hosted runners: same directory name, so the same `-ci` project.
		const first = tempDir("buncargo-runner-1-");
		const second = tempDir("buncargo-runner-2-");
		const ci = (root: string) =>
			allocate(root, { projectName: "lullu-app-ci", suffix: "ci" });
		ci(first);
		expect(() => ci(second)).toThrow(`which ${first} (ci) already uses`);
		process.env.BUNCARGO_PORT_OFFSET = "2500";
		expect(() => ci(second)).toThrow(`which ${first} (ci) already uses`);
	});

	it("does not refuse a read, its own checkout through a link, or a config without worktree isolation", () => {
		const first = tempDir("buncargo-shared-a-");
		const second = tempDir("buncargo-shared-b-");
		const link = join(tempDir("buncargo-shared-link-"), "first");
		symlinkSync(first, link);
		const shared = (
			root: string,
			options: Partial<AllocatePortBlockInput> = {},
		) => allocate(root, { projectName: "lullu-shared", ...options });
		shared(first);
		expect(() => shared(link)).not.toThrow();
		expect(() =>
			readPlan(second, { projectName: "lullu-shared" }),
		).not.toThrow();
		expect(() => shared(second, { worktreeIsolation: false })).not.toThrow();
	});

	it("says when the refused config sits below the top of a Git worktree", () => {
		const main = tempDir("buncargo-main-");
		const worktree = tempDir("buncargo-wt-");
		writeFileSync(
			join(worktree, ".git"),
			`gitdir: ${main}/.git/worktrees/feature-x\n`,
		);
		const nested = join(worktree, "example", "playground");
		const top = join(main, "example", "playground");
		mkdirSync(nested, { recursive: true });
		mkdirSync(top, { recursive: true });
		plan(top, "lullu-playground");
		expect(() => plan(nested, "lullu-playground")).toThrow(
			`${nested} is below the top of Git worktree feature-x`,
		);
	});

	it("suggests the first pin clear of both offsets and ports above a full range", () => {
		const root = tempDir("buncargo-full-range-");
		fillPortRange(root, [1, 2, 3]);
		pinClaim(tempDir("buncargo-pinned-"), "pinned", 9100, [12_100]);
		pinClaim(tempDir("buncargo-cross-"), "cross", 9500, [
			FULL_RANGE_BASE_PORT + 9200,
		]);
		const before = readAllOffsetClaims();
		expect(() =>
			allocate(root, { services: { db: { port: FULL_RANGE_BASE_PORT } } }),
		).toThrow("buncargo ports pin 9300");
		expect(readAllOffsetClaims()).toEqual(before);
	});

	it("never gives two checkouts overlapping blocks, whatever their offsets", async () => {
		// a 3000 and b 3100: offset 200 is 3200/3300, offset 100 is 3100/3200.
		const first = tempDir("buncargo-overlap-a-");
		const second = tempDir("buncargo-overlap-b-");
		const blocks = (root: string, projectName: string) =>
			allocate(root, {
				projectName,
				services: { a: { port: 3000 }, b: { port: 3100 } },
			});
		pinClaim(first, "lullu-a", 200, [3200, 3300]);
		await releasedClaim(second, "lullu-b", 100, [3100, 3200]);
		const a = blocks(first, "lullu-a");
		const b = blocks(second, "lullu-b");
		expect(a.offset).toBe(200);
		const taken = new Set(Object.values(a.ports));
		expect(Object.values(b.ports).filter((port) => taken.has(port))).toEqual(
			[],
		);
		expect(warnings.join("\n")).toContain(
			`port 3200 is in the block ${first} claims`,
		);
		// The move sticks, whichever starts next.
		expect(blocks(first, "lullu-a").offset).toBe(a.offset);
		expect(blocks(second, "lullu-b").offset).toBe(b.offset);
	});

	it("claims a block's Tailscale HTTPS ports without probing them, and keeps other checkouts off them", async () => {
		const first = tempDir("buncargo-https-a-");
		const second = tempDir("buncargo-https-b-");
		pinClaim(first, "lullu-a", 200, [5373]);
		await releasedClaim(second, "lullu-b", 100, [25273]);
		// Tailscale's listener on the first checkout's own HTTPS port fails
		// the bind probe, exactly as a stranger would.
		const a = allocate(first, {
			services: {},
			apps: resolveApps({ web: { port: 5173, devCommand: "true" } }),
			getOwner: (port) => (port === 25373 ? { kind: "unidentified" } : null),
			companionPorts: (ports) =>
				ports.web === undefined ? [] : [ports.web + 20_000],
		});
		expect(a.offset).toBe(200);
		expect(readOffsetClaims()[first]?.ports).toEqual([5373, 25373]);

		// 25273 at offset 100 is the first checkout's HTTPS port.
		const b = allocate(second, {
			projectName: "lullu-b",
			services: { other: { port: 25273 } },
		});
		expect(b.offset).not.toBe(100);
		expect(warnings.join("\n")).toContain(
			`port 25373 is in the block ${first} claims`,
		);
	});

	it("claims and probes an app's extra ports with its block", async () => {
		const first = tempDir("buncargo-extra-a-");
		const second = tempDir("buncargo-extra-b-");
		// An emulator suite: the UI is the app's port, the emulators 100 apart,
		// which is exactly the offset step.
		const apps = resolveApps({
			firebase: { port: 4000, extraPorts: [9099, 9199], devCommand: "true" },
		});
		pinClaim(first, "lullu-a", 100, [4100]);
		await releasedClaim(second, "lullu-b", 0, [4000, 9099, 9199]);
		const a = allocate(first, { services: {}, apps });
		expect(a.offset).toBe(100);
		expect(readOffsetClaims()[first]?.ports).toEqual([4100, 9199, 9299]);

		// At offset 0 the second checkout's 9199 is the first one's auth port.
		const b = allocate(second, { projectName: "lullu-b", services: {}, apps });
		expect(b.offset).not.toBe(0);

		// And a stranger on an extra port moves the block too.
		const third = allocate(second, {
			projectName: "lullu-b",
			services: {},
			apps,
			getOwner: (port) => (port === 9099 + b.offset ? FOREIGN : null),
		});
		expect(third.offset).not.toBe(b.offset);
	});

	it("refuses a partial start whose claimed block another checkout's claim overlaps", async () => {
		const root = tempDir("buncargo-partial-claim-");
		const other = tempDir("buncargo-partial-other-");
		pinClaim(root, "lullu-a", 100, [3100, 5532]);
		pinClaim(other, "lullu-b", 1100, [3100]);
		expect(() =>
			allocate(root, {
				apps: resolveApps({ marketing: { port: 3000, devCommand: false } }),
				probeNames: ["marketing"],
			}),
		).toThrow(`claimed allocation: port 3100 is in the block ${other} claims`);
		expect(readOffsetClaims()[root]?.offset).toBe(100);
	});

	it("says why its claimed block is not used when another checkout took it", async () => {
		const root = tempDir("buncargo-moved-");
		const other = tempDir("buncargo-taker-");
		await releasedClaim(root, "lullu-a", 2500, [7932]);
		pinClaim(other, "lullu-b", 2500, [7932]);
		const allocated = plan(root);
		expect(allocated.offset).not.toBe(2500);
		expect(warnings.join("\n")).toContain(
			`Offset 2500 not used: offset 2500 is claimed by ${other}`,
		);
	});
});

describe("pinOffset", () => {
	it("claims the block", () => {
		const root = tempDir("buncargo-pin-");
		expect(pin(root, { offset: 2500 })).toEqual({ pinned: { postgres: 7932 } });
		expect(readOffsetClaims()[root]).toMatchObject({
			offset: 2500,
			ports: [7932],
		});
	});

	it("refuses a project name another existing checkout claims, as a run does", () => {
		const root = tempDir("buncargo-pin-");
		const other = tempDir("buncargo-pin-other-");
		const pinIsolated = (worktreeIsolation?: boolean) =>
			pin(root, { offset: 2500, worktreeIsolation });
		pinClaim(other, "lullu-a", 1100, [6532]);
		const result = pinIsolated();
		expect(result).toMatchObject({ claimed: false });
		expect("refused" in result && result.refused).toContain(
			`${root} would run under Compose project lullu-a, which ${other} already uses`,
		);
		expect(() => allocate(root)).toThrow(
			"refused" in result ? result.refused : "",
		);
		expect(Object.keys(readOffsetClaims())).toEqual([other]);

		expect(pinIsolated(false)).toEqual({ pinned: { postgres: 7932 } });
	});

	it("leaves a block another checkout claimed while its ports were probed", () => {
		const root = tempDir("buncargo-pin-");
		const other = tempDir("buncargo-pin-other-");
		const result = pin(root, {
			offset: 2500,
			// The probe runs outside the claims lock, so another checkout's
			// allocation can take the block meanwhile.
			getOwner: () => {
				pinClaim(other, "lullu-b", 2500, [7932]);
				return null;
			},
		});
		expect(result).toEqual({
			refused: `Offset 2500 is not free: offset 2500 is claimed by ${other}.`,
			claimed: true,
		});
		expect(Object.keys(readOffsetClaims())).toEqual([other]);
	});
});

describe("slab port mode", () => {
	const services = {
		postgres: { port: 5432 },
		clickhouse: { port: 8123, secondaryPort: 9000 },
	};
	const apps = {
		api: { port: 3000 },
		firebase: { port: 4000, extraPorts: [9099, 8080, 9150] },
		web: { port: 3001 },
	};

	it("packs services, secondary ports, apps, and extraPorts contiguously below 32768", () => {
		const root = tempDir("buncargo-slab-");
		const plan = allocate(root, { services, apps, portMode: "slab" });

		const base = computeBaseSlab({ projectPrefix: "lullu" });
		expect(plan.portMode).toBe("slab");
		expect(plan.offset).toBe(base);
		expect(plan.offset).toBeGreaterThanOrEqual(SLAB_PORT_MIN);
		expect(plan.offset + SLAB_STRIDE_BASE - 1).toBeLessThan(32768);
		expect(plan.ports).toEqual({
			postgres: base,
			clickhouse: base + 1,
			clickhouseSecondary: base + 2,
			api: base + 3,
			firebase: base + 4,
			// firebase extraPorts occupy base + 5, base + 6, base + 7
			web: base + 8,
		});
		expect(allocatedExtraPorts(apps, plan.ports, "slab")).toEqual([
			base + 5,
			base + 6,
			base + 7,
		]);
		const claim = readOffsetClaims()[root];
		expect(claim).toBeDefined();
		expect(claim && isSlabClaim(claim)).toBe(true);
		expect(claim?.ports).toEqual([
			base,
			base + 1,
			base + 2,
			base + 3,
			base + 4,
			base + 5,
			base + 6,
			base + 7,
			base + 8,
		]);

		// Subsequent read honors the slab claim without probing.
		expect(readPlan(root, { services, apps, portMode: "slab" })).toEqual({
			offset: base,
			ports: plan.ports,
			provenance: "claim",
			portMode: "slab",
		});
	});

	it("grows stride in multiples of 32 for stacks with more than 32 ports", () => {
		expect(slabStride(0)).toBe(32);
		expect(slabStride(32)).toBe(32);
		expect(slabStride(33)).toBe(64);
		expect(slabStride(65)).toBe(96);
	});

	it("re-allocates cleanly and warns when a checkout switches between offset and slab modes while stopped", () => {
		const root = tempDir("buncargo-mode-switch-");
		const offsetPlan = allocate(root, {
			apps: { api: { port: 3000 } },
			portMode: "offset",
		});
		expect(offsetPlan.portMode).toBe("offset");
		expect(offsetPlan.offset).toBeLessThan(SLAB_PORT_MIN);

		const warn = spyOn(console, "warn").mockImplementation(() => {});
		const slabPlan = allocate(root, {
			apps: { api: { port: 3000 } },
			portMode: "slab",
		});
		const warnings = warn.mock.calls.join("\n");
		warn.mockRestore();
		expect(slabPlan.portMode).toBe("slab");
		expect(slabPlan.offset).toBeGreaterThanOrEqual(SLAB_PORT_MIN);
		expect(slabPlan.ports).toEqual({
			postgres: slabPlan.offset,
			api: slabPlan.offset + 1,
		});
		expect(warnings).toMatch(/from "offset".* to "slab"/);
	});

	it("refuses offset <-> slab mode transition while this checkout is still running on its old port block", () => {
		const root = tempDir("buncargo-mode-switch-live-");
		const offsetPlan = allocate(root, {
			apps: { api: { port: 3000 } },
			portMode: "offset",
		});

		expect(() =>
			allocate(root, {
				apps: { api: { port: 3000 } },
				portMode: "slab",
				getOwner: (port) =>
					port === offsetPlan.ports.api
						? {
								kind: "process",
								pids: [process.pid],
								command: "bun",
								cwd: root,
							}
						: null,
			}),
		).toThrow(/Cannot switch portMode from "offset" to "slab"/);
	});

	it("avoids collisions between slab checkouts and offset checkouts on overlapping ports", () => {
		const offsetRoot = tempDir("buncargo-mixed-offset-");
		const slabRoot = tempDir("buncargo-mixed-slab-");
		const slabBase = computeBaseSlab({ projectPrefix: "lullu" });

		pinClaim(offsetRoot, "other-offset", slabBase - 5432, [slabBase]);

		const plan = allocate(slabRoot, { portMode: "slab" });

		expect(plan.offset).toBe(slabBase + SLAB_STRIDE_BASE);
		expect(plan.provenance).toBe("shifted");
	});

	it("keeps BUNCARGO_PORT_OFFSET shifting base ports even when portMode is slab", () => {
		const root = tempDir("buncargo-slab-env-");
		process.env.BUNCARGO_PORT_OFFSET = "200";
		const plan = readPlan(root, {
			apps: { api: { port: 3000 } },
			portMode: "slab",
		});
		expect(plan).toEqual({
			offset: 200,
			ports: { postgres: 5632, api: 3200 },
			provenance: "env",
			portMode: "offset",
		});
	});

	it("pins a slab base port with pinOffset", () => {
		const root = tempDir("buncargo-slab-pin-");
		expect(
			pin(root, {
				projectName: "lullu-slab",
				apps: { api: { port: 3000 } },
				offset: 15000,
				portMode: "slab",
			}),
		).toEqual({ pinned: { postgres: 15000, api: 15001 } });
		expect(readOffsetClaims()[root]).toMatchObject({
			offset: 15000,
			ports: [15000, 15001],
			mode: "slab",
		});
	});

	it("uses persisted claim.mode over port-containment heuristics so offset claims with wrapped companion ports stay offset", () => {
		const root = tempDir("buncargo-mode-field-");
		// Simulate an offset-mode claim whose wrapped Tailscale HTTPS companion
		// port happens to equal claim.offset (e.g., offset 15000, ports include 15000).
		withOffsetClaimsLock(() =>
			claimOffset({
				root,
				offset: 15000,
				ports: [15000, 20432],
				projectName: "wrapped-offset",
				mode: "offset",
			}),
		);
		const stored = readOffsetClaims()[root];
		expect(stored?.mode).toBe("offset");
		expect(stored && isSlabClaim(stored)).toBe(false);

		// An older CLI drops `mode`: port containment tells.
		expect(isSlabClaim({ offset: 15000, ports: [15000, 15001] })).toBe(true);
		expect(isSlabClaim({ offset: 200, ports: [5632] })).toBe(false);
	});
});
