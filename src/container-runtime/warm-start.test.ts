import { describe, expect, it } from "bun:test";
import { resolveServices } from "../config/resolve";
import { freePorts, NOT_CI, withEnv } from "../core/test-env.testing";
import { dockerRuntimeAdapter } from "../docker/adapter";
import { DOCKER_LIST_ARGS } from "../docker/containers";
import { dockerListLine, useFakeDocker } from "../docker/fake-docker.testing";
import { BUNCARGO_LABELS, serviceHashEnv } from "../docker-compose/interpolate";
import { ensureServicesRunning } from "./ensure-services";

const fakeDocker = useFakeDocker();

describe("ensureServicesRunning against Docker", () => {
	it("forks docker once on a warm start with every service up", async () => {
		const docker = fakeDocker({ ps: { stdout: "" } });
		const [port] = freePorts(1);
		const start = (wait: boolean) =>
			withEnv({ PATH: `${docker.root}:${process.env.PATH}` }, () =>
				ensureServicesRunning({
					runtime: dockerRuntimeAdapter(),
					root: docker.root,
					projectName: "demo",
					envVars: {},
					services: resolveServices({
						postgres: { port, healthCheck: "pg_isready" },
					}),
					ports: { postgres: port },
					model: { services: { postgres: { image: "postgres:16" } } },
					verbose: false,
					wait,
				}),
			);

		// Cold: nothing listed, so the start brings the stack up.
		expect((await start(false)).started).toBe(true);
		const hash = docker.upHashes()[serviceHashEnv("postgres")];
		expect(hash).toBeDefined();

		// Warm: the container runs from this config and Docker reports it healthy.
		docker.setReplies({
			ps: {
				stdout: `${dockerListLine({
					id: "a1",
					name: "demo-postgres-1",
					status: "Up 3 minutes (healthy)",
					ports: `127.0.0.1:${port}->5432/tcp`,
					project: "demo",
					root: docker.root,
					service: "postgres",
					serviceHash: hash,
				})}\n`,
			},
		});
		docker.resetCalls();
		expect((await start(true)).started).toBe(false);
		// Only about this project: Docker is slower the more containers it lists.
		expect(docker.calls()).toEqual([
			[
				...DOCKER_LIST_ARGS,
				"--filter",
				`label=${BUNCARGO_LABELS.project}=demo`,
			],
		]);

		// Every start asks again: whoever removed the container since, an app
		// must never start on an answer from before.
		docker.setReplies({ ps: { stdout: "" } });
		expect((await start(false)).started).toBe(true);
	});

	it("lists the containers once when it brings them up", async () => {
		const docker = fakeDocker({ ps: { stdout: "" } });
		const [port] = freePorts(1);
		await ensureServicesRunning({
			runtime: dockerRuntimeAdapter({ binary: docker.binary }),
			root: docker.root,
			projectName: "demo",
			envVars: {},
			services: resolveServices({
				postgres: { port, healthCheck: async () => true },
			}),
			ports: { postgres: port },
			model: { services: { postgres: { image: "postgres:16" } } },
			verbose: false,
		});
		expect(docker.calls().map(([command]) => command)).toEqual([
			"ps",
			"compose",
		]);
	});

	it("asks Docker to start only when the listing fails", async () => {
		const docker = fakeDocker({
			ps: { exitCode: 1, stderr: "Cannot connect to the Docker daemon" },
			version: { exitCode: 1, stderr: "Cannot connect to the Docker daemon" },
		});

		// Outside CI: there Docker's preflight waits out its 90 s start window.
		await withEnv(NOT_CI, () =>
			expect(
				ensureServicesRunning({
					runtime: dockerRuntimeAdapter({ binary: docker.binary }),
					root: docker.root,
					projectName: "demo",
					envVars: {},
					services: resolveServices({ postgres: { healthCheck: false } }),
					ports: {},
					model: { services: { postgres: { image: "postgres:16" } } },
					verbose: false,
					autoStartRuntime: false,
				}),
			).rejects.toThrow(/Docker is not running/),
		);
		expect(docker.calls()[0]?.[0]).toBe("ps");
		expect(docker.calls().map((args) => args[0])).toContain("version");
	});
});
