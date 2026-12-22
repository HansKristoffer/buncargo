import { beforeEach, describe, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	fakeAppleRuntime,
	fakeRuntime,
} from "../../../container-runtime/fake-runtime.testing";
import { claimOffset } from "../../../core/offset-claims";
import {
	NOT_CI,
	useTempDirs,
	useTempHome,
	withEnv,
} from "../../../core/test-env.testing";
import {
	type FakeDockerReply,
	fakeDocker,
} from "../../../docker/fake-docker.testing";
import type { CheckResult } from "../../checks";
import { spawnCli } from "../../cli.testing";
import {
	doctorReportLines,
	liveAppOnPort,
	profileOnlyResults,
	prunableVolumesNote,
} from "./doctor";

const tempDir = useTempDirs();
let dir: string;

beforeEach(() => {
	dir = tempDir("buncargo-doctor-");
	writeFileSync(
		join(dir, "dev.config.ts"),
		`export default { projectPrefix: "doctorhosts", services: {}, apps: { web: { port: 5173, devCommand: "true" } }, options: { hosts: true } };`,
	);
});
/** `buncargo doctor`'s report, under the test run's isolated HOME and runtimes. */
async function doctor(
	overrides: Record<string, string>,
	args: string[] = [],
): Promise<string> {
	return (await doctorRun(overrides, args)).report;
}

async function doctorRun(
	overrides: Record<string, string>,
	args: string[] = [],
): Promise<{ report: string; code: number }> {
	// Looking like a developer's machine: CI turns every hosts mode off.
	const { stdout, stderr, exitCode } = await spawnCli(
		dir,
		["doctor", ...args],
		{
			env: { ...NOT_CI, ...overrides },
		},
	);
	return { report: `${stdout}${stderr}`, code: exitCode };
}

/**
 * A config whose `probe` integration fails a check only with the option a
 * profile gives it, as Kanpla's `functions` profile adds the Functions
 * emulator and with it the Node check.
 */
function writeProfileConfig(): void {
	writeFileSync(
		join(dir, "dev.config.ts"),
		`const probe = (options = {}) => ({
			name: "probe",
			withOptions: (more) => probe({ ...options, ...more }),
			setupChecks: [
				{
					name: "Probe is happy",
					check: () => options.strict ? { ok: false, detail: "strict" } : true,
				},
			],
		});
		export default {
			projectPrefix: "doctorprofile",
			services: {},
			apps: { web: { port: 5173, devCommand: "true" } },
			integrations: [probe()],
			profiles: { strict: { integrations: { probe: { strict: true } } } },
		};`,
	);
}

describe("buncargo doctor", () => {
	it("checks required local hosts in a Tailscale shell and reports explicit opt-out", async () => {
		writeFileSync(
			join(dir, "dev.config.ts"),
			`export default {projectPrefix:"local", services:{}, apps:{web:{port:5173,devCommand:"true"}}, options:{hosts:true}, profiles:{login:{requireLocalHttps:true}}};`,
		);
		const args = ["--profile=login"];
		const report = await doctor({ BUNCARGO_HOSTS: "tailscale" }, args);
		expect(report).toContain("Named-hosts CA is not trusted");
		expect(report).not.toContain("Tailscale is not reachable");
		const off = await doctorRun({ BUNCARGO_HOSTS: "0" }, args);
		expect(off.code).toBe(1);
		expect(off.report).toContain("requires local HTTPS");
		const dev = await spawnCli(dir, ["dev", ...args, "--no-hosts"], {
			env: NOT_CI,
		});
		expect(dev.exitCode).not.toBe(0);
		expect(dev.stderr + dev.stdout).toContain("Remove --no-hosts");
	}, 30000);
	it("says named hosts are off with BUNCARGO_HOSTS=0, rather than failing the daemon and CA", async () => {
		const report = await doctor({ BUNCARGO_HOSTS: "0" });
		expect(report).toContain("✓ Named hosts are off");
		expect(report).not.toContain("Named-hosts daemon is not running");
		expect(report).not.toContain("Named-hosts CA is not trusted");
	}, 30_000);

	it("checks Tailscale instead of the loopback daemon with BUNCARGO_HOSTS=tailscale", async () => {
		// The test run's `tailscale` on PATH is a stub that fails.
		const report = await doctor({ BUNCARGO_HOSTS: "tailscale" });
		expect(report).toContain(
			"✓ Named hosts are served through Tailscale (BUNCARGO_HOSTS=tailscale)",
		);
		expect(report).toContain("✗ Tailscale: Tailscale is not reachable");
		expect(report).not.toContain("Named-hosts daemon is not running");
		expect(report).not.toContain("Named-hosts CA is not trusted");
	}, 30_000);
});

describe("buncargo doctor without services", () => {
	it("leaves the container runtime out", async () => {
		const report = await doctor({ BUNCARGO_HOSTS: "0" });
		expect(report).not.toMatch(
			/Docker|container runtime|doctor --fix` starts it/i,
		);
	}, 30_000);
});

describe("buncargo doctor and profiles", () => {
	it("runs the checks only another profile makes relevant, named with it, as warnings", async () => {
		writeProfileConfig();
		const { report, code } = await doctorRun({ BUNCARGO_HOSTS: "0" });
		expect(report).toContain("✓ Probe is happy");
		expect(report).toContain(
			"⚠ warning: Probe is happy (profile strict) (strict) (`buncargo doctor --profile=strict` checks it)",
		);
		expect(code).toBe(0);
	}, 30_000);

	// Kanpla's `functions` profile re-ran every Firebase check, the worker
	// check's registry read and `ps` among them, to compare one.
	it("re-runs only the checks of the integrations a profile changes", async () => {
		writeProfileConfig();
		const counter = join(dir, "untouched-runs");
		writeFileSync(
			join(dir, "dev.config.ts"),
			readFileSync(join(dir, "dev.config.ts"), "utf8").replace(
				"integrations: [probe()],",
				`integrations: [probe(), {
						name: "untouched",
						setupChecks: [{
							name: "Untouched is happy",
							check: () => {
								require("node:fs").appendFileSync(${JSON.stringify(counter)}, "x");
								return true;
							},
						}],
					}],`,
			),
		);
		const { report } = await doctorRun({ BUNCARGO_HOSTS: "0" });
		expect(report).toContain("(profile strict)");
		expect(readFileSync(counter, "utf8")).toBe("x");
	}, 30_000);

	it("checks the named profile with --profile, and fails on its issues", async () => {
		writeProfileConfig();
		const { report, code } = await doctorRun({ BUNCARGO_HOSTS: "0" }, [
			"--profile=strict",
		]);
		expect(report).toContain("✓ Profile strict");
		expect(report).toContain("✗ Probe is happy (strict)");
		expect(report).not.toContain("(profile strict)");
		expect(code).toBe(1);
	}, 30_000);

	it("refuses an unknown profile and names the ones there are", async () => {
		writeProfileConfig();
		const { report, code } = await doctorRun({ BUNCARGO_HOSTS: "0" }, [
			"--profile=nope",
		]);
		expect(report).toContain("nope");
		expect(report).toContain("strict");
		expect(report).not.toContain("buncargo doctor\n");
		expect(code).toBe(1);
	}, 30_000);
});

describe("profileOnlyResults", () => {
	const result = (name: string, ok: boolean, detail?: string): CheckResult =>
		ok
			? { check: { name, check: () => true }, ok, detail }
			: { check: { name, check: () => true }, ok, detail, severity: "warning" };

	it("keeps what differs from the selected environment, named with the profile", () => {
		const selected = [result("Node", true), result("Java", true)];
		const inProfile = [
			result("Node", true, "Node 22"),
			result("Java", true),
			result("Emulator", false, "missing"),
		];
		expect(
			profileOnlyResults("functions", selected, inProfile).map((item) => [
				item.check.name,
				item.ok,
			]),
		).toEqual([
			["Node (profile functions)", true],
			["Emulator (profile functions)", false],
		]);
	});
});

describe("liveAppOnPort", () => {
	const run = (sessionId: string, port: number, status = "ready") => ({
		sessionId,
		apps: [{ name: "admin", port, status } as never],
	});

	it("names the app of the active run, or of which run when there are several", () => {
		expect(liveAppOnPort([run("s1", 27100)], 27100)).toBe(
			"admin of the active run",
		);
		expect(liveAppOnPort([run("s1", 1), run("s2", 27100)], 27100)).toBe(
			"admin of run s2",
		);
		expect(liveAppOnPort([run("s1", 27100, "stopped")], 27100)).toBeUndefined();
		expect(liveAppOnPort([run("s1", 27100, "failed")], 27100)).toBeUndefined();
		expect(liveAppOnPort([], 27100)).toBeUndefined();
	});

	// The live Firebase CLI on its emulator ports read as a process no run started.
	it("names the app whose extra ports hold it", () => {
		const firebase = {
			sessionId: "s1",
			apps: [
				{
					name: "firebase",
					port: 27102,
					extraPorts: [32199, 27500],
					status: "ready",
				} as never,
			],
		};
		expect(liveAppOnPort([firebase], 32199)).toBe("firebase of the active run");
	});
});

describe("prunableVolumesNote", () => {
	useTempHome();

	it("counts the volumes `prune` would propose and names `prune --dry-run`", async () => {
		// 215 of them built up on one machine while doctor said "No issues found".
		const claim = (root: string, projectName: string) =>
			claimOffset({ root, offset: 100, ports: [5532], projectName });
		claim(join(dir, "deleted-a"), "app-a");
		claim(join(dir, "deleted-b"), "app-b");
		claim(dir, "app-here");
		const runtime = fakeRuntime({
			listVolumes: async () =>
				["app-a", "app-b", "app-here"].map((project) => ({
					name: `${project}_db`,
					project,
					runtime: "docker" as const,
				})),
			volumeSizes: async () =>
				new Map([
					["app-a_db", 1_200_000_000],
					["app-b_db", 80_000_000],
					["app-here_db", 9_000_000_000],
				]),
		});

		expect(await prunableVolumesNote([runtime], [], [])).toBe(
			"2 volumes of deleted checkouts (1.3 GB) can be reclaimed. Review them with `buncargo prune --dry-run`; removing them destroys their data.",
		);
	});

	it("says the size is unknown where the runtime cannot measure volumes", async () => {
		claimOffset({
			root: join(dir, "deleted"),
			offset: 100,
			ports: [5532],
			projectName: "app-gone",
		});
		const runtime = fakeAppleRuntime({
			listVolumes: async () => [
				{ name: "app-gone_db", project: "app-gone", runtime: "apple" },
			],
		});

		expect(await prunableVolumesNote([runtime], [], [])).toBe(
			"1 volume of deleted checkouts (size unknown) can be reclaimed. Review them with `buncargo prune --dry-run`; removing them destroys their data.",
		);
	});
});

describe("doctorReportLines", () => {
	it("marks a warning as one, not with the ✓ of a passing check", () => {
		const lines = doctorReportLines({
			notes: ["Docker is reachable"],
			warnings: ["Node 22 (.nvmrc) (running 24.21.0)"],
			issues: [],
		});
		expect(lines).toContain("  ✓ Docker is reachable");
		expect(lines).toContain("  ⚠ warning: Node 22 (.nvmrc) (running 24.21.0)");
		expect(lines.some((line) => line.includes("✓ warning"))).toBe(false);
		expect(lines.at(-1)).toBe("No issues found.");
	});

	// A wrapper's users have no `buncargo` on PATH to run the fix with.
	it("names the wrapper CLI in its fixes", () => {
		const lines = withEnv({ BUNCARGO_CLI_NAME: "acme-dev" }, () =>
			doctorReportLines({
				notes: [],
				warnings: [],
				issues: ["The CA is not trusted. Run `buncargo hosts install`."],
			}),
		);
		expect(lines).toContain(
			"  ✗ The CA is not trusted. Run `acme-dev hosts install`.",
		);
	});
});

// Doctor asked the runtime the same question in several checks: the probe
// again for the port owners (and with the configured binary dropped), a
// listing of containers even with the daemon down, the probe again before
// the orphan sweep, and a listing apiece for the port owners, the sweep and
// the prunable volumes. It now lists each runtime once, and that listing is
// the probe.
describe("buncargo doctor's docker processes", () => {
	async function doctorDockerCalls(replies: Record<string, FakeDockerReply>) {
		const docker = fakeDocker(replies);
		try {
			writeFileSync(
				join(dir, "dev.config.ts"),
				`export default {
					projectPrefix: "doctorforks",
					docker: { runtime: "docker", binary: ${JSON.stringify(docker.binary)} },
					services: { postgres: { port: 15432, docker: { image: "postgres:16" } } },
					apps: { web: { port: 15173, devCommand: "true" } },
				};`,
			);
			await doctorRun({
				// A home of its own: with another test's spent claims in a shared
				// one (plain `bun test`, the publish job's), the sweep lists the
				// volumes a second time to retire them.
				HOME: join(dir, "home"),
				BUNCARGO_HOSTS: "0",
				BUNCARGO_PORT_OFFSET: "0",
				// An unpinned `docker` is the fake too, so every fork is counted.
				PATH: `${docker.root}:${process.env.PATH}`,
			});
			return docker.calls().map((args) => args.slice(0, 2).join(" "));
		} finally {
			docker.remove();
		}
	}

	// Was 8, then 5: `docker version`, three listings and the volume listing.
	it("lists a running Docker once", async () => {
		expect(
			await doctorDockerCalls({ version: { stdout: "27.0.0\n" } }),
		).toEqual([
			// The probe, and what the port owners, the sweep and the prunable
			// volumes read.
			"ps --all",
			"volume ls",
		]);
	}, 30_000);

	// Was 7, then 3 with `docker version` twice.
	it("asks a stopped Docker why once", async () => {
		const down = {
			exitCode: 1,
			stderr:
				"Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n",
		};
		expect(await doctorDockerCalls({ version: down, ps: down })).toEqual([
			// The listing that failed is the probe.
			"ps --all",
			// `ensureRunning`'s own diagnosis of why it is down.
			"version --format",
			"context show",
		]);
	}, 30_000);
});
