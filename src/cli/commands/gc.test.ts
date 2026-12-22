import { beforeAll, describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { REGISTRY_VERSION, type RunEntry } from "../../core/run-registry";
import { runEntry } from "../../core/run-registry.testing";
import { fakeBinary, useTempDirs } from "../../core/test-env.testing";
import { dockerListLine } from "../../docker/fake-docker.testing";
import { runCli } from "../cli.testing";
import type { GcJson } from "../json-documents";

const tempDir = useTempDirs("all");

let base: string;
let existing: string;
let idleWorktree: string;
let goneWorktree: string;
let goneNoVolumes: string;
let fakeDocker: string;

beforeAll(() => {
	base = tempDir("buncargo-gc-");
	existing = join(base, "existing");
	idleWorktree = join(base, "idle-wt");
	goneWorktree = join(base, "gone-wt");
	goneNoVolumes = join(base, "gone-clean");
	mkdirSync(existing);
	mkdirSync(idleWorktree);

	fakeDocker = fakeBinary(
		base,
		"docker",
		`echo "$*" >> "${base}/calls"
case "$1 $2" in
  "info "*) exit 0 ;;
  "ps --all"|"ps -a")
    if [ "$(grep -c "^ps " "${base}/calls")" = "$(cat "${base}/state/fail-ps" 2>/dev/null)" ]; then
      echo "daemon hung" >&2
      exit 1
    fi
    if [ -f "${base}/state/downed" ]; then
      grep -v -F -f "${base}/state/downed" "${base}/state/containers" 2>/dev/null || true
    else
      cat "${base}/state/containers"
    fi ;;
  "compose "*)
    [ -f "${base}/state/refuse-down" ] && { echo "down refused" >&2; exit 1; }
    for arg in "$@"; do
      if [ "$prev" = "-p" ]; then
        echo "$arg" >> "${base}/state/downed"
      fi
      prev="$arg"
    done ;;
  "volume ls")
    if [ -f "${base}/state/removed-volumes" ]; then
      grep -v -F -f "${base}/state/removed-volumes" "${base}/state/volumes" 2>/dev/null || true
    else
      cat "${base}/state/volumes"
    fi ;;
  "volume rm")
    shift 2
    for vol in "$@"; do
      if grep -qx "$vol" "${base}/state/refuse-volumes" 2>/dev/null; then
        echo "volume is in use" >&2
        exit 1
      fi
      echo "$vol" >> "${base}/state/removed-volumes"
    done ;;
esac
exit 0
`,
	);
});

function setupState(input: {
	containers?: string[];
	volumes?: string[];
	claims?: Record<string, object> | string;
	runs?: RunEntry[];
}) {
	const home = join(base, "home");
	rmSync(home, { recursive: true, force: true });
	rmSync(join(base, "state"), { recursive: true, force: true });
	rmSync(join(base, "calls"), { force: true });
	mkdirSync(join(home, ".buncargo"), { recursive: true });
	mkdirSync(join(base, "state"), { recursive: true });

	writeFileSync(
		join(base, "state", "containers"),
		(input.containers ?? []).map((line) => `${line}\n`).join(""),
	);
	writeFileSync(
		join(base, "state", "volumes"),
		(input.volumes ?? []).map((line) => `${line}\n`).join(""),
	);
	if (typeof input.claims === "string") {
		writeFileSync(join(home, ".buncargo", "offsets.json"), input.claims);
	} else if (input.claims) {
		writeFileSync(
			join(home, ".buncargo", "offsets.json"),
			JSON.stringify({ version: 1, claims: input.claims }),
		);
	}
	if (input.runs) {
		writeFileSync(
			join(home, ".buncargo", "runs.json"),
			JSON.stringify({ version: REGISTRY_VERSION, runs: input.runs }),
		);
	}
	return home;
}

function claim(
	projectName: string,
	offset: number,
	usedAt: string,
	extra: Record<string, unknown> = {},
) {
	return {
		offset,
		ports: [5432 + offset],
		projectName,
		updatedAt: usedAt,
		usedAt,
		...extra,
	};
}

function runGc(
	home: string,
	args: string[],
	extraEnv: Record<string, string> = {},
) {
	return runCli(base, ["gc", ...args], {
		env: {
			HOME: home,
			BUNCARGO_CONTAINER_BINARY: fakeDocker,
			BUNCARGO_CONTAINER_RUNTIME: "docker",
			BUNCARGO_PRUNE_DELETED_CHECKOUTS: "0",
			NO_COLOR: "1",
			...extraEnv,
		},
	});
}

describe("buncargo gc", () => {
	const oldIso = new Date(Date.now() - 4 * 3_600_000).toISOString();
	const recentIso = new Date(Date.now() - 5 * 60_000).toISOString();

	function fixture() {
		return setupState({
			containers: [
				dockerListLine({
					id: "c-existing",
					project: "gc-existing",
					service: "db",
					state: "running",
					status: "Up 5m",
					root: existing,
				}),
				dockerListLine({
					id: "c-idle",
					project: "gc-idle",
					service: "db",
					state: "running",
					status: "Up 4h",
					root: idleWorktree,
				}),
				dockerListLine({
					id: "c-gone",
					project: "gc-gone",
					service: "db",
					state: "running",
					status: "Up 4h",
					root: goneWorktree,
				}),
			],
			volumes: [
				"gc-existing_pg\tgc-existing",
				"gc-idle_pg\tgc-idle",
				"gc-gone_pg\tgc-gone",
			],
			claims: {
				[existing]: claim("gc-existing", 100, recentIso),
				[idleWorktree]: claim("gc-idle", 200, oldIso),
				[goneWorktree]: claim("gc-gone", 300, oldIso),
				[goneNoVolumes]: claim("gc-gone-clean", 400, oldIso),
			},
		});
	}

	it("previews everything with --dry-run --json without mutating containers, volumes or offsets.json", () => {
		const home = fixture();
		const offsetsBefore = readFileSync(
			join(home, ".buncargo", "offsets.json"),
			"utf8",
		);

		const result = runGc(home, ["--dry-run", "--json"]);

		expect(result.exitCode).toBe(0);
		const doc = JSON.parse(result.stdout) as GcJson;
		expect(Object.keys(doc).sort()).toEqual([
			"claims",
			"dryRun",
			"failed",
			"skippedVolumes",
			"stacks",
			"tempDirs",
			"volumes",
		]);
		expect(doc.dryRun).toBe(true);
		expect(doc.stacks.map((s) => s.projectName).sort()).toEqual([
			"gc-gone",
			"gc-idle",
		]);
		expect(doc.volumes.map((v) => v.name)).toEqual(["gc-gone_pg"]);
		expect(doc.claims.map((c) => c.key).sort()).toEqual(
			[goneNoVolumes, goneWorktree].sort(),
		);
		expect(readFileSync(join(home, ".buncargo", "offsets.json"), "utf8")).toBe(
			offsetsBefore,
		);
		const calls = readFileSync(join(base, "calls"), "utf8");
		expect(calls).not.toContain("compose ");
		expect(calls).not.toContain("volume rm");
	});

	it("stops orphaned stacks, removes deleted-checkout volumes and prunes stale claims with --yes", () => {
		const home = fixture();

		const result = runGc(home, ["--yes", "--json"]);

		expect(result.exitCode).toBe(0);
		const doc = JSON.parse(result.stdout) as GcJson;
		expect(doc.dryRun).toBe(false);
		expect(doc.stacks.map((s) => s.projectName).sort()).toEqual([
			"gc-gone",
			"gc-idle",
		]);
		expect(doc.volumes).toMatchObject([{ name: "gc-gone_pg", removed: true }]);
		expect(doc.claims.map((c) => c.key).sort()).toEqual(
			[goneNoVolumes, goneWorktree].sort(),
		);
		expect(doc.failed).toEqual([]);

		// Existing checkouts' claims stay; deleted checkouts' claims are gone.
		const offsetsAfter = JSON.parse(
			readFileSync(join(home, ".buncargo", "offsets.json"), "utf8"),
		) as { claims: Record<string, unknown> };
		expect(Object.keys(offsetsAfter.claims).sort()).toEqual(
			[existing, idleWorktree].sort(),
		);

		// Existing idle worktree's database volume was never removed.
		const removedVols = readFileSync(
			join(base, "state", "removed-volumes"),
			"utf8",
		).trim();
		expect(removedVols).toBe("gc-gone_pg");
	});

	it("reports a volume Docker refuses as failed and not removed, and keeps its claim", () => {
		const home = fixture();
		writeFileSync(join(base, "state", "refuse-volumes"), "gc-gone_pg\n");

		const result = runGc(home, ["--yes", "--json"]);

		expect(result.exitCode).toBe(1);
		const doc = JSON.parse(result.stdout) as GcJson;
		expect(doc.volumes).toMatchObject([{ name: "gc-gone_pg", removed: false }]);
		expect(doc.failed).toEqual([
			{
				target: "volume gc-gone_pg",
				error: expect.stringContaining("volume is in use"),
			},
		]);
		expect(doc.claims.map((c) => c.key)).toEqual([goneNoVolumes]);
	});

	it("keeps deleted-checkout volumes and their claims when run non-interactively without --yes", () => {
		const home = fixture();

		const result = runGc(home, ["--json"]);

		expect(result.exitCode).toBe(0);
		const doc = JSON.parse(result.stdout) as GcJson;
		expect(doc.stacks.map((s) => s.projectName).sort()).toEqual([
			"gc-gone",
			"gc-idle",
		]);
		expect(doc.skippedVolumes).toBe(1);
		expect(doc.volumes).toMatchObject([{ name: "gc-gone_pg", removed: false }]);
		// The deleted checkout with no volumes is pruned; the one with a kept
		// volume keeps its claim so a later `gc --yes` or `prune` can still find it.
		expect(doc.claims.map((c) => c.key)).toEqual([goneNoVolumes]);
	});

	// A listing that failed is not an empty one: what it could not show still
	// stands as far as `gc` knows.
	describe("when one docker listing fails half way", () => {
		const container = (project: string, root: string) =>
			dockerListLine({
				id: `c-${project}`,
				project,
				service: "db",
				state: "running",
				status: "Up 4h",
				root,
			});
		const failListing = (nth: number) =>
			writeFileSync(join(base, "state", "fail-ps"), String(nth));

		it("keeps the claim of a deleted checkout whose container it could not take down", () => {
			const home = setupState({
				containers: [container("gc-gone", goneWorktree)],
				claims: { [goneWorktree]: claim("gc-gone", 300, oldIso) },
			});
			writeFileSync(join(base, "state", "refuse-down"), "");
			// The sweep's, the volume decision's, then the one before claims go.
			failListing(3);

			const result = runGc(home, ["--yes"]);

			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain("daemon hung");
			const { claims } = JSON.parse(
				readFileSync(join(home, ".buncargo", "offsets.json"), "utf8"),
			) as { claims: Record<string, unknown> };
			expect(Object.keys(claims)).toEqual([goneWorktree]);
		});

		it("keeps the entry of a crashed run whose container still stands", () => {
			const home = setupState({
				containers: [
					container("gc-gone", goneWorktree),
					container("gc-existing", existing),
				],
				claims: {
					[goneWorktree]: claim("gc-gone", 300, oldIso),
					[existing]: claim("gc-existing", 100, recentIso),
				},
				runs: [
					runEntry({
						sessionId: "crashed",
						projectName: "gc-existing",
						root: existing,
						services: [{ name: "db", status: "ready" }],
					}),
				],
			});
			// The sweep's, then the one that follows a stack it stopped.
			failListing(2);

			const result = runGc(home, ["--yes"]);

			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain("Stopped 1 orphaned stack");
			const { runs } = JSON.parse(
				readFileSync(join(home, ".buncargo", "runs.json"), "utf8"),
			) as { runs: RunEntry[] };
			expect(runs.map((run) => run.sessionId)).toEqual(["crashed"]);
		});
	});

	it("fails with exit 1 and touches nothing when offsets.json is unreadable", () => {
		const home = setupState({ claims: "{ corrupt" });

		const result = runGc(home, ["--yes"]);

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("offsets.json could not be read");
		expect(readFileSync(join(home, ".buncargo", "offsets.json"), "utf8")).toBe(
			"{ corrupt",
		);
	});

	it("removes stack, volume and claim in one pass when a deleted checkout has a dead runs.json entry", () => {
		const home = setupState({
			containers: [
				dockerListLine({
					id: "c-gone",
					project: "gc-gone",
					service: "db",
					state: "running",
					status: "Up 4h",
					root: goneWorktree,
				}),
			],
			volumes: ["gc-gone_pg\tgc-gone"],
			claims: { [goneWorktree]: claim("gc-gone", 300, oldIso) },
			runs: [
				runEntry({
					sessionId: "dead-gone",
					projectName: "gc-gone",
					root: goneWorktree,
					pid: 1,
					services: [{ name: "db", status: "ready" }],
				}),
			],
		});

		const dry = runGc(home, ["--dry-run", "--json"]);
		expect(dry.exitCode).toBe(0);
		const dryDoc = JSON.parse(dry.stdout) as GcJson;
		expect(dryDoc.stacks.map((s) => s.projectName)).toEqual(["gc-gone"]);
		expect(dryDoc.volumes.map((v) => v.name)).toEqual(["gc-gone_pg"]);
		expect(dryDoc.claims.map((c) => c.key)).toEqual([goneWorktree]);

		const live = runGc(home, ["--yes", "--json"]);
		expect(live.exitCode).toBe(0);
		const liveDoc = JSON.parse(live.stdout) as GcJson;
		expect(liveDoc.stacks.map((s) => s.projectName)).toEqual(["gc-gone"]);
		expect(liveDoc.volumes).toMatchObject([
			{ name: "gc-gone_pg", removed: true },
		]);
		expect(liveDoc.claims.map((c) => c.key)).toEqual([goneWorktree]);
	});

	it("reports volumes settled under BUNCARGO_PRUNE_DELETED_CHECKOUTS=1 without bypassing --yes for newly deleted checkouts", () => {
		const settledGone = join(base, "settled-gone");
		const freshGone = join(base, "fresh-gone");
		const home = setupState({
			volumes: ["gc-settled_pg\tgc-settled", "gc-fresh_pg\tgc-fresh"],
			claims: {
				[settledGone]: claim("gc-settled", 300, oldIso, {
					deletedSeenAt: oldIso,
				}),
				[freshGone]: claim("gc-fresh", 400, oldIso),
			},
		});

		const result = runGc(home, ["--json"], {
			BUNCARGO_PRUNE_DELETED_CHECKOUTS: "1",
		});

		expect(result.exitCode).toBe(0);
		const doc = JSON.parse(result.stdout) as GcJson;
		expect(doc.volumes).toContainEqual(
			expect.objectContaining({ name: "gc-settled_pg", removed: true }),
		);
		expect(doc.volumes).toContainEqual(
			expect.objectContaining({ name: "gc-fresh_pg", removed: false }),
		);
		expect(doc.skippedVolumes).toBe(1);
		expect(doc.claims.map((c) => c.key)).toEqual([settledGone]);
	});

	it("removes a deleted checkout's marked temp folder, keeps an existing one's, and lists it with --dry-run", () => {
		const home = setupState({});
		const goneDir = join(base, "bcfb-gone0000");
		const keptDir = join(base, "bcfb-kept0000");
		const unmarkedDir = join(base, "bcfb-none0000");
		mkdirSync(goneDir, { recursive: true });
		mkdirSync(keptDir, { recursive: true });
		mkdirSync(unmarkedDir, { recursive: true });
		// The link to the checkout it stood in for: removed, never followed.
		symlinkSync(existing, join(goneDir, "project"), "dir");
		writeFileSync(join(existing, "keep.txt"), "data");
		const mark = (dir: string, root: string) =>
			writeFileSync(
				join(dir, ".buncargo-owner.json"),
				JSON.stringify({ owner: "firebase", roots: [root] }),
			);
		mark(goneDir, goneWorktree);
		mark(keptDir, existing);

		// The folders sit in `base`, which stands in for the system temp dirs.
		const tmp = { BUNCARGO_TEMP_PARENTS: base };
		const preview = runGc(home, ["--dry-run", "--json"], tmp);
		expect(preview.exitCode).toBe(0);
		expect((JSON.parse(preview.stdout) as GcJson).tempDirs).toEqual([
			{
				path: goneDir,
				owner: "firebase",
				root: goneWorktree,
				reason: "checkout deleted",
				removed: false,
			},
		]);
		expect(existsSync(goneDir)).toBe(true);

		const result = runGc(home, [], tmp);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain(
			"Removed 1 temp folder of deleted checkouts",
		);
		expect(existsSync(goneDir)).toBe(false);
		expect(existsSync(keptDir)).toBe(true);
		expect(existsSync(unmarkedDir)).toBe(true);
		expect(readFileSync(join(existing, "keep.txt"), "utf8")).toBe("data");
	});
});
