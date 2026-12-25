import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ComposeDocument } from "../docker-compose";
import { dockerRuntimeAdapter } from "./adapter";
import {
	dockerListLine,
	type FakeDockerReply,
	useFakeDocker,
} from "./fake-docker.testing";
import { startContainers, stopContainers } from "./lifecycle";

const docker = useFakeDocker();

/** A reply that fails with `stderr`, as Docker does. */
const fails = (stderr: string): FakeDockerReply => ({ stderr, exitCode: 1 });

describe("stopContainers", () => {
	it("tears a stack down by project name when its checkout and compose file are gone", async () => {
		const { root: dir, binary, calls } = docker();
		const gone = join(dir, "deleted-worktree");
		await stopContainers(
			{
				root: gone,
				projectName: "demo",
				composeFile: join(gone, ".buncargo", "compose.yml"),
				verbose: false,
			},
			binary,
		);
		expect(calls().at(-1)).toEqual(["compose", "-p", "demo", "down"]);
	});

	it("removes the volumes by Compose's project label when the compose file is gone", async () => {
		const {
			root: dir,
			binary,
			calls,
		} = docker({
			"volume ls": { stdout: "demo_postgres_data\ndemo_redis_data" },
		});
		await stopContainers(
			{
				root: join(dir, "deleted-worktree"),
				projectName: "demo",
				composeFile: ".buncargo/compose.yml",
				removeVolumes: true,
				verbose: false,
			},
			binary,
		);
		const recorded = calls();
		expect(recorded.slice(0, 2)).toEqual([
			["compose", "-p", "demo", "down"],
			[
				"volume",
				"ls",
				"-q",
				"--filter",
				"label=com.docker.compose.project=demo",
			],
		]);
		expect(
			recorded.slice(2).sort((a, b) => (a[2] ?? "").localeCompare(b[2] ?? "")),
		).toEqual([
			["volume", "rm", "demo_postgres_data"],
			["volume", "rm", "demo_redis_data"],
		]);
	});

	it("fails naming the volumes it could not remove", async () => {
		const { root: dir, binary } = docker({
			"volume ls": { stdout: "demo_postgres_data" },
			"volume rm": fails("volume is in use"),
		});
		await expect(
			stopContainers(
				{
					root: join(dir, "deleted-worktree"),
					projectName: "demo",
					composeFile: ".buncargo/compose.yml",
					removeVolumes: true,
					verbose: false,
				},
				binary,
			),
		).rejects.toThrow(
			"Removed demo's containers but kept these volumes: demo_postgres_data (volume is in use)",
		);
	});

	it("finds a compose file relative to the checkout from any working directory", async () => {
		const { root: dir, binary, calls } = docker();
		mkdirSync(join(dir, ".buncargo"));
		writeFileSync(join(dir, ".buncargo", "compose.yml"), "services: {}\n");
		const elsewhere = join(dir, "apps", "platform");
		mkdirSync(elsewhere, { recursive: true });

		const cwd = process.cwd();
		process.chdir(elsewhere);
		try {
			await stopContainers(
				{
					root: dir,
					projectName: "demo",
					composeFile: ".buncargo/compose.yml",
					removeVolumes: true,
					verbose: false,
				},
				binary,
			);
		} finally {
			process.chdir(cwd);
		}

		expect(calls().at(-1)).toEqual([
			"compose",
			"-f",
			".buncargo/compose.yml",
			"-p",
			"demo",
			"down",
			"-v",
		]);
	});

	it("hands compose the file, and the volumes flag, while the checkout exists", async () => {
		const { root: dir, binary, calls } = docker();
		const composeFile = join(dir, "compose.yml");
		writeFileSync(composeFile, "services: {}\n");
		await stopContainers(
			{
				root: dir,
				projectName: "demo",
				composeFile,
				removeVolumes: true,
				verbose: false,
			},
			binary,
		);
		expect(calls().at(-1)).toEqual([
			"compose",
			"-f",
			composeFile,
			"-p",
			"demo",
			"down",
			"-v",
		]);
	});

	it("reads a stopped daemon off compose's own failure, without probing first", async () => {
		const {
			root: dir,
			binary,
			calls,
		} = docker({
			"compose down": fails(
				"Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
			),
		});
		// A daemon that is not there has already stopped everything, so this
		// is success, not a failure to report.
		await stopContainers(
			{ root: dir, projectName: "demo", verbose: false },
			binary,
		);
		// One call: the `docker info` probe this used to pay on every teardown
		// is gone, because the failure itself carried the answer.
		expect(calls()).toEqual([["compose", "-p", "demo", "down"]]);
	});

	it("does not call a daemon that refuses this user stopped after a streamed teardown failed", async () => {
		// Verbose streams compose's stderr to the terminal, so only the probe
		// is left to say why: a daemon this user may not open may still run
		// every container, and "Nothing to stop" would be a lie.
		const { root: dir, binary } = docker({
			"compose down": fails("permission denied"),
			version: fails(
				"permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock",
			),
		});
		await expect(
			stopContainers({ root: dir, projectName: "demo", verbose: true }, binary),
		).rejects.toThrow(
			/Could not stop demo's containers.*cannot open its socket/,
		);
	});

	it("has nothing to stop when the probe after a streamed failure finds the daemon down", async () => {
		const down =
			"Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?";
		const { root: dir, binary } = docker({
			"compose down": fails(down),
			version: fails(down),
		});
		await stopContainers(
			{ root: dir, projectName: "demo", verbose: true },
			binary,
		);
	});

	it("refuses to report volumes removed while the daemon is stopped", async () => {
		const { root: dir, binary } = docker({
			"compose down": fails(
				"Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
			),
		});
		const composeFile = join(dir, "compose.yml");
		writeFileSync(composeFile, "services: {}\n");
		await expect(
			stopContainers(
				{
					root: dir,
					projectName: "demo",
					composeFile,
					removeVolumes: true,
					verbose: false,
				},
				binary,
			),
		).rejects.toThrow(/volumes of demo were not removed/);
	});

	it("names the missing Compose plugin instead of passing Docker's words on", async () => {
		const { root: dir, binary } = docker({
			"compose down": fails("docker: 'compose' is not a docker command."),
		});
		await expect(
			stopContainers(
				{ root: dir, projectName: "demo", verbose: false },
				binary,
			),
		).rejects.toThrow(/Docker Compose is not available to this process/);
	});

	it("still reports a teardown that failed for any other reason", async () => {
		const { root: dir, binary } = docker({
			"compose down": fails(
				"Error response from daemon: error while removing network: network demo_default has active endpoints",
			),
		});
		await expect(
			stopContainers(
				{ root: dir, projectName: "demo", verbose: false },
				binary,
			),
		).rejects.toThrow(/network demo_default has active endpoints/);
	});

	it("does not call a daemon that refuses this user stopped off compose's own failure", async () => {
		const { root: dir, binary } = docker({
			"compose down": fails(
				'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: Get "http://%2Fvar%2Frun%2Fdocker.sock/v1.47/containers/json": dial unix /var/run/docker.sock: connect: permission denied',
			),
		});
		await expect(
			stopContainers(
				{ root: dir, projectName: "demo", verbose: false },
				binary,
			),
		).rejects.toThrow(
			/Could not stop demo's containers.*cannot open its socket/,
		);
	});

	it("fails a teardown the daemon did not answer in time, rather than reporting nothing to stop", async () => {
		const { root: dir, binary } = docker({
			"compose down": { delayMs: 60_000 },
		});
		await expect(
			stopContainers(
				{ root: dir, projectName: "demo", verbose: false, timeoutMs: 300 },
				binary,
			),
		).rejects.toThrow(
			/Could not stop demo's containers.*did not answer in time/,
		);
	});
});

/** A quiet `up` of nothing in particular, for what Compose answers it with. */
const UP = {
	projectName: "demo",
	envVars: {},
	model: { services: {} },
	serviceNames: [],
	verbose: false,
};

describe("startContainers", () => {
	it("names the missing Compose plugin instead of passing Docker's words on", async () => {
		const { root: dir, binary } = docker({
			"compose up": fails("docker: 'compose' is not a docker command."),
		});
		await expect(startContainers({ ...UP, root: dir }, binary)).rejects.toThrow(
			/Docker Compose is not available to this process/,
		);
	});

	it("names the container holding a port, asking the same docker that failed", async () => {
		const port = 47913;
		const { root: dir, binary } = docker({
			"compose up": fails(
				`Bind for 0.0.0.0:${port} failed: port is already allocated`,
			),
			ps: {
				stdout: dockerListLine({
					id: "abc123",
					name: "other-postgres-1",
					ports: `0.0.0.0:${port}->5432/tcp`,
					composeProject: "other",
				}),
			},
		});
		await expect(startContainers({ ...UP, root: dir }, binary)).rejects.toThrow(
			`port ${port} held by container other-postgres-1 (project other)`,
		);
	});

	// Readiness is polled against the published ports afterwards, on both
	// backends; Compose's own `--wait` would only make `up` slower.
	it("starts the adapter's services without Compose's --wait", async () => {
		const { root: dir, binary, calls } = docker();
		await dockerRuntimeAdapter({ binary }).up({
			root: dir,
			projectName: "demo",
			envVars: {},
			model: { services: {} },
			serviceNames: ["postgres"],
			verbose: false,
		});
		expect(calls().at(-1)).toEqual([
			"compose",
			"-p",
			"demo",
			"up",
			"-d",
			"postgres",
		]);
	});

	describe("on an engine", () => {
		const healthcheck = {
			test: ["CMD", "redis-cli", "ping"],
			interval: "10s",
			retries: 3,
			start_period: "30s",
			start_interval: "250ms",
		};

		/** The file `up` was given, by an engine answering with `apiVersion`. */
		async function upFileOn(apiVersion: string, model: ComposeDocument) {
			const fake = docker({ version: { stdout: `${apiVersion}\n` } });
			await startContainers(
				{ ...UP, root: fake.root, model, composeFile: "compose.yml" },
				fake.binary,
			);
			const file = fake.calls().at(-1)?.[2] ?? "";
			return { file, root: fake.root, calls: fake.calls() };
		}

		it("with start_interval hands compose the generated file", async () => {
			const model = { services: { redis: { healthcheck } } };
			for (const apiVersion of ["1.44", "1.56", "2.0", ""]) {
				expect((await upFileOn(apiVersion, model)).file).toBe("compose.yml");
			}
		});

		// Compose refuses the whole `up` there, so the check keeps its fast pace.
		it("older than start_interval hands compose a copy without it", async () => {
			const { file, root } = await upFileOn("1.41", {
				services: { redis: { healthcheck }, web: { image: "web" } },
			});
			expect(file).toBe("compose.no-start-interval.yml");

			const written = await Bun.file(join(root, file)).text();
			expect(Bun.YAML.parse(written)).toEqual({
				services: {
					redis: {
						healthcheck: {
							test: ["CMD", "redis-cli", "ping"],
							interval: "250ms",
							retries: 20,
							start_period: "30s",
						},
					},
					web: { image: "web" },
				},
			});
		});

		it("is not asked its version for services without start_interval", async () => {
			const { calls } = await upFileOn("1.41", {
				services: { web: { image: "web" } },
			});
			expect(calls.map(([command]) => command)).toEqual(["compose"]);
		});
	});
});
