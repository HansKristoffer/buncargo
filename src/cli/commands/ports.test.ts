import { afterEach, beforeEach, expect, it, setSystemTime } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	FULL_RANGE_BASE_PORT,
	fillPortRange,
} from "../../core/full-port-range.testing";
import {
	claimOffset,
	readAllOffsetClaims,
	withOffsetClaimsLock,
} from "../../core/offset-claims";
import { allocatePortBlock } from "../../core/port-allocation";
import { publishRun } from "../../core/run-registry";
import { ownRunEntry } from "../../core/run-registry.testing";
import {
	NOT_CI,
	useEnv,
	useTempDirs,
	useTempHome,
} from "../../core/test-env.testing";
import { spawnCli } from "../cli.testing";
import { runCommand } from "../command-spec";
import { parsePinnedOffset, portsCommand } from "./ports";

const handlePorts = (args: string[]) => runCommand(portsCommand, args);

// The claims and the run registry live under HOME: each test's own.
// Releasing a claim asks no container runtime anything.
useTempHome();
useEnv({ BUNCARGO_PORT_OFFSET: undefined });
const tempDir = useTempDirs();
const stdinTTY = process.stdin.isTTY;
let dir: string;
let stale: string;
let other: string;
beforeEach(() => {
	dir = tempDir("buncargo-ports-release-");
	process.stdin.isTTY = false;
	stale = join(dir, "old-worktree");
	other = join(dir, "other");
	mkdirSync(stale);
	mkdirSync(other);
	withOffsetClaimsLock(() => {
		claimOffset({
			root: stale,
			offset: 1100,
			ports: [6532],
			projectName: "lullu-playground",
		});
		claimOffset({
			root: stale,
			offset: 1200,
			ports: [6632],
			projectName: "lullu-playground-ci",
			suffix: "ci",
		});
		claimOffset({
			root: other,
			offset: 1300,
			ports: [6732],
			projectName: "lullu-other",
		});
	});
});
afterEach(() => {
	process.stdin.isTTY = stdinTTY;
});

const claimedNames = () =>
	Object.values(readAllOffsetClaims()).map((claim) => claim.projectName);

it("releases a stale claim that refuses another checkout, only once confirmed", async () => {
	const main = join(dir, "main");
	mkdirSync(main);
	const run = () =>
		allocatePortBlock({
			claim: true,
			projectPrefix: "lullu",
			projectName: "lullu-playground",
			root: main,
			services: { postgres: { port: 5432 } },
			getOwner: () => null,
		});
	expect(run).toThrow(`\`buncargo ports release --root ${stale}\``);

	await expect(handlePorts(["release", "--root", stale])).rejects.toThrow(
		`Refusing to release ${stale}'s claims without a terminal.`,
	);
	expect(claimedNames()).toEqual([
		"lullu-playground",
		"lullu-playground-ci",
		"lullu-other",
	]);

	expect(await handlePorts(["release", "--root", stale, "--yes"])).toBe(0);
	expect(claimedNames()).toEqual(["lullu-other"]);
	expect(run().offset).toBeGreaterThan(0);
	expect(await handlePorts(["release", `--root=${stale}`, "--yes"])).toBe(0);
});

it("exits 3 when a run used a claim after it was listed, and keeps that claim", async () => {
	// The listing is read before the first await, so the run's claim lands
	// between the listing and the release, as a start racing the command does.
	const release = handlePorts(["release", "--root", stale, "--yes"]);
	setSystemTime(new Date(Date.now() + 60_000));
	try {
		withOffsetClaimsLock(() =>
			claimOffset({
				root: stale,
				offset: 1200,
				ports: [6632],
				projectName: "lullu-playground-ci",
				suffix: "ci",
			}),
		);
	} finally {
		setSystemTime();
	}

	expect(await release).toBe(3);
	expect(claimedNames()).toEqual(["lullu-playground-ci", "lullu-other"]);
});

it("refuses to release the claims of a checkout that is running", async () => {
	await publishRun(
		ownRunEntry({
			sessionId: "ports-release-run",
			projectPrefix: "lullu",
			projectName: "lullu-playground",
			root: stale,
		}),
	);
	await expect(
		handlePorts(["release", "--root", stale, "--yes"]),
	).rejects.toThrow(`${stale} is running (pid ${process.pid})`);
	expect(claimedNames()).toHaveLength(3);
});

it("pins whole steps only, so a pinned block lines up with allocated ones", () => {
	expect(parsePinnedOffset("2500", "offset")).toBe(2500);
	for (const value of ["2550", "-100", "x"])
		expect(() => parsePinnedOffset(value, "offset")).toThrow("steps of 100");

	expect(parsePinnedOffset("15000", "slab")).toBe(15000);
	for (const value of ["1023", "65536", "x"])
		expect(() => parsePinnedOffset(value, "slab")).toThrow("1024 and 65535");
});

it("takes the checkout only through --root, and --root only for release", async () => {
	expect(await handlePorts(["release"])).toBe(1);
	expect(await handlePorts(["--root", stale])).toBe(1);
	expect(claimedNames()).toHaveLength(3);
});

it("releases only the claims idle for longer than the duration, of checkouts with no run and no containers", async () => {
	const { roots } = fillPortRange(dir, [2, 30, 10]);
	// holder-2 was last used ten days ago, but its finished run's database
	// waits out the idle hold.
	await publishRun({
		...ownRunEntry({
			sessionId: "held",
			projectPrefix: "holder",
			projectName: "holder-2",
			root: roots[2],
		}),
		processIdentity: "v2:a run that has ended",
		services: [{ name: "db", status: "ready" }],
	});

	await expect(handlePorts(["release", "--idle=7d"])).rejects.toThrow(
		"Refusing to release 1 claim without a terminal.",
	);
	expect(await handlePorts(["release", "--idle", "7", "--yes"])).toBe(0);
	const reclaimed = Object.entries(readAllOffsetClaims())
		.filter(([, claim]) => claim.reclaimedAt !== undefined)
		.map(([key]) => key);
	expect(reclaimed).toEqual([roots[1]]);
	for (const value of ["soon", "0"])
		expect(await handlePorts(["release", `--idle=${value}`, "--yes"])).toBe(1);
	expect(
		await handlePorts(["release", "--idle=7d", "--root", stale, "--yes"]),
	).toBe(1);
	expect(claimedNames()).toHaveLength(3);
});

/** A checkout with no block while every block is claimed, and its CLI. */
function unallocatedCheckout() {
	fillPortRange(dir, [2, 30, 10]);
	const checkout = join(dir, "fresh");
	mkdirSync(checkout);
	writeFileSync(
		join(checkout, "dev.config.ts"),
		`export default { projectPrefix: "fresh", services: { postgres: { port: ${FULL_RANGE_BASE_PORT} } } };`,
	);
	const cli = (...args: string[]) => spawnCli(checkout, args, { env: NOT_CI });
	return { checkout, cli };
}

it("answers status --json and ports in a checkout with no block while every block is claimed", async () => {
	const { checkout, cli } = unallocatedCheckout();

	const [status, ports] = await Promise.all([
		cli("status", "--json"),
		cli("ports"),
	]);

	expect(status.exitCode).toBe(0);
	expect(JSON.parse(status.stdout).portOffsetProvenance).toBe("unallocated");
	expect(status.stderr).toContain(`${checkout} has no port block yet`);
	expect(ports.exitCode).toBe(0);
	expect(ports.stdout).toContain("fresh-fresh: offset");
	expect(ports.stdout).toContain("(unallocated)");
	expect(ports.stdout).toContain(`${join(dir, "holder-1")} (30d ago, idle)`);
});

it("pins a block for a checkout that has none while every block is claimed", async () => {
	const { cli } = unallocatedCheckout();

	// Block 0: one past the range lies among the ports the OS hands out.
	const pin = await cli("ports", "pin", "0");

	expect(pin.exitCode).toBe(0);
	const pinned = await cli("status", "--json");
	expect(JSON.parse(pinned.stdout)).toMatchObject({
		portOffset: 0,
		portOffsetProvenance: "claim",
	});
});
