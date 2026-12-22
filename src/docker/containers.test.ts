import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import {
	buncargoContainersOf,
	portOwnersOf,
	serviceStatesOf,
} from "../container-runtime/containers";
import { isContainerUp } from "../container-runtime/inventory";
import { useTempDirs, withEnv } from "../core/test-env.testing";
import { BUNCARGO_LABELS } from "../docker-compose/interpolate";
import {
	listDockerContainersAsync,
	parseDockerExitCode,
	parseDockerHealth,
	parseDockerPorts,
} from "./containers";
import { dockerListLine, useFakeDocker } from "./fake-docker.testing";

const fakeDocker = useFakeDocker();
const tempDir = useTempDirs();

function listing(...lines: string[]) {
	const fake = fakeDocker({ ps: { stdout: `${lines.join("\n")}\n` } });
	return listDockerContainersAsync(fake.binary);
}

describe("listDockerContainersAsync", () => {
	it("reads state, health, exit code, ports and labels from one line", async () => {
		const [container] = await listing(
			dockerListLine({
				id: "a1",
				name: "demo-postgres-1",
				status: "Up 3 minutes (healthy)",
				ports: "0.0.0.0:5532->5432/tcp, [::]:5532->5432/tcp",
				project: "demo",
				root: "/work/demo",
				service: "postgres",
				serviceHash: "abc",
			}),
		);
		expect(container).toEqual({
			id: "a1",
			name: "demo-postgres-1",
			state: "running",
			runtimeState: "running",
			status: "Up 3 minutes (healthy)",
			healthy: true,
			ports: [5532],
			targetPorts: { 5532: 5432 },
			portsText: "0.0.0.0:5532->5432/tcp, [::]:5532->5432/tcp",
			labels: {
				composeProject: "demo",
				project: "demo",
				root: "/work/demo",
				service: "postgres",
				serviceHash: "abc",
			},
		});
	});

	it("throws when Docker cannot answer, rather than listing nothing", async () => {
		const fake = fakeDocker({
			ps: { exitCode: 1, stderr: "Cannot connect to the Docker daemon" },
		});
		await expect(listDockerContainersAsync(fake.binary)).rejects.toThrow(
			/Cannot connect/,
		);
	});

	it("does not take a one-off `compose run` container for the service", async () => {
		const containers = await listing(
			dockerListLine({
				id: "a1",
				project: "demo",
				service: "postgres",
				oneOff: true,
			}),
		);
		expect(serviceStatesOf(containers, "demo")).toEqual([]);
	});
});

describe("the Engine's own listing", () => {
	/** A listing by a daemon that gives `answer`, beside a `docker` that lists one container. */
	async function fromEngine(answer: () => Response) {
		const socket = join(tempDir("buncargo-engine-"), "docker.sock");
		const asked: string[] = [];
		const server = Bun.serve({
			unix: socket,
			fetch(request) {
				const { pathname, search } = new URL(request.url);
				asked.push(pathname + decodeURIComponent(search));
				return answer();
			},
		});
		const cli = fakeDocker({
			ps: { stdout: dockerListLine({ id: "from-cli", project: "demo" }) },
		});
		const env = {
			DOCKER_HOST: `unix://${socket}`,
			PATH: `${cli.root}:${process.env.PATH}`,
		};
		try {
			const containers = await withEnv(env, () =>
				listDockerContainersAsync(undefined, { project: "demo" }),
			);
			return { containers, asked };
		} finally {
			server.stop(true);
		}
	}

	it("reads like the line `docker ps` prints for the same container", async () => {
		const labels = {
			[BUNCARGO_LABELS.project]: "demo",
			[BUNCARGO_LABELS.service]: "postgres",
			"com.docker.compose.project": "demo",
			"com.docker.compose.oneoff": "False",
		};
		const tcp = { PrivatePort: 5432, PublicPort: 5532, Type: "tcp" };
		const { containers, asked } = await fromEngine(() =>
			Response.json([
				{
					Id: "a1b2c3d4e5f6a7b8c9",
					Names: ["/demo-postgres-1"],
					State: "running",
					Status: "Up 3 minutes (healthy)",
					Ports: [
						{ IP: "0.0.0.0", ...tcp },
						{ PrivatePort: 9000, Type: "tcp" },
					],
					Labels: labels,
				},
				// Podman's answer for a container with neither.
				{
					Id: "b2",
					Names: ["/bare"],
					State: "exited",
					Status: "Exited (137) 1 hour ago",
					Ports: null,
					Labels: null,
				},
			]),
		);

		expect(containers).toEqual(
			await listing(
				dockerListLine({
					id: "a1b2c3d4e5f6",
					name: "demo-postgres-1",
					status: "Up 3 minutes (healthy)",
					ports: "0.0.0.0:5532->5432/tcp, 9000/tcp",
					project: "demo",
					service: "postgres",
				}),
				dockerListLine({
					id: "b2",
					name: "bare",
					state: "exited",
					status: "Exited (137) 1 hour ago",
				}),
			),
		);
		expect(asked).toEqual([
			`/containers/json?all=1&filters={"label":["${BUNCARGO_LABELS.project}=demo"]}`,
		]);
	});

	it("leaves it to `docker ps` when the socket gives no listing", async () => {
		for (const answer of [
			() => new Response("[]", { status: 500 }),
			() => Response.json({ message: "client version is too old" }),
			() => new Response("<html>"),
		]) {
			const { containers } = await fromEngine(answer);
			expect(containers.map(({ id }) => id)).toEqual(["from-cli"]);
		}
	});
});

describe("serviceStatesOf a Docker listing", () => {
	it("reports a stopped or restarting container as not serving, with its exit code", async () => {
		const containers = await listing(
			dockerListLine({
				id: "a1",
				state: "exited",
				status: "Exited (137) 3 minutes ago",
				project: "demo",
				service: "redis",
			}),
			dockerListLine({
				id: "b2",
				state: "restarting",
				status: "Restarting (1) 2 seconds ago",
				project: "demo",
				service: "search",
			}),
			dockerListLine({ id: "c3", project: "other", service: "redis" }),
			dockerListLine({ id: "d4", name: "unlabelled" }),
		);
		expect(serviceStatesOf(containers, "demo")).toEqual([
			{ service: "redis", state: "stopped", serving: false, exitCode: 137 },
			{ service: "search", state: "restarting", serving: false, exitCode: 1 },
		]);
	});
});

describe("portOwnersOf a Docker listing", () => {
	it("counts a paused or restarting container as holding its ports, an exited one not", async () => {
		const containers = await listing(
			dockerListLine({
				id: "a1",
				state: "paused",
				ports: "0.0.0.0:5432->5432/tcp",
			}),
			dockerListLine({
				id: "b2",
				state: "restarting",
				ports: "0.0.0.0:6379->6379/tcp",
			}),
			dockerListLine({
				id: "c3",
				state: "exited",
				ports: "0.0.0.0:8025->8025/tcp",
			}),
		);
		expect([...portOwnersOf(containers, "docker").keys()]).toEqual([
			5432, 6379,
		]);
	});

	it("names the checkout buncargo labelled a container with, and no root for a stranger's", async () => {
		const owners = portOwnersOf(
			await listing(
				dockerListLine({
					id: "a1",
					name: "bliss-redis-1",
					ports: "0.0.0.0:13379->6379/tcp",
					project: "bliss",
					root: "/work/bliss",
				}),
				dockerListLine({ id: "b2", ports: "0.0.0.0:8080->80/tcp" }),
			),
			"docker",
		);
		expect(owners.get(13379)).toEqual({
			id: "a1",
			name: "bliss-redis-1",
			composeProject: "bliss",
			root: "/work/bliss",
			runtime: "docker",
		});
		expect(owners.get(8080)?.root).toBeUndefined();
	});
});

describe("parseDockerPorts", () => {
	it("collects every published host port once, ranges expanded", () => {
		expect(
			parseDockerPorts(
				"0.0.0.0:5532->5432/tcp, [::]:5532->5432/tcp, 0.0.0.0:8000-8002->8000-8002/tcp",
			).ports,
		).toEqual([5532, 8000, 8001, 8002]);
	});

	// A container port with no host mapping is not reachable from the host, so
	// it cannot be the one holding a port we want.
	it("ignores unpublished container ports", () => {
		expect(parseDockerPorts("5432/tcp").ports).toEqual([]);
		expect(parseDockerPorts("").ports).toEqual([]);
	});
});

describe("parseDockerExitCode", () => {
	it("reads the code of a stopped or restarting container, negative ones too", () => {
		expect(parseDockerExitCode("Exited (137) 3 minutes ago")).toBe(137);
		expect(parseDockerExitCode("exited (-1) 1 second ago")).toBe(-1);
		expect(parseDockerExitCode("Restarting (2) 1 second ago")).toBe(2);
		expect(parseDockerExitCode("Up 3 minutes")).toBeUndefined();
	});
});

describe("parseDockerHealth", () => {
	it("reads Docker's own healthcheck verdict", () => {
		expect(parseDockerHealth("Up 3 minutes (healthy)")).toBe(true);
		expect(parseDockerHealth("Up 3 minutes (unhealthy)")).toBe(false);
	});

	// A container with no healthcheck has not answered, which is not the same
	// as answering "no": reading it as healthy would skip a probe wrongly.
	it("says nothing about a missing or starting healthcheck", () => {
		expect(parseDockerHealth("Up 3 minutes")).toBeUndefined();
		expect(
			parseDockerHealth("Up 2 seconds (health: starting)"),
		).toBeUndefined();
	});
});

/** The buncargo containers in a Docker listing of `lines`. */
async function inventoryOf(...lines: string[]) {
	const fake = fakeDocker({ ps: { stdout: `${lines.join("\n")}\n` } });
	const listed = await listDockerContainersAsync(fake.binary);
	return buncargoContainersOf(listed, "docker");
}

describe("a Docker listing as the inventory", () => {
	it("reads the state and the human status as separate columns", async () => {
		const [container] = await inventoryOf(
			dockerListLine({
				id: "abc123",
				name: "gey-main-postgres-1",
				status: "Up 3 minutes (healthy)",
				ports: "0.0.0.0:5433->5432/tcp",
				project: "gey-main",
				root: "/repo",
				worktree: "t3code-1c22f5fa",
				service: "postgres",
			}),
		);
		expect(container).toEqual({
			id: "abc123",
			name: "gey-main-postgres-1",
			state: "running",
			status: "Up 3 minutes (healthy)",
			ports: "0.0.0.0:5433->5432/tcp",
			project: "gey-main",
			root: "/repo",
			worktree: "t3code-1c22f5fa",
			service: "postgres",
			runtime: "docker",
		});
		expect(container && isContainerUp(container)).toBe(true);
	});

	it("reports an exited container as down however its status reads", async () => {
		const [container] = await inventoryOf(
			dockerListLine({
				id: "abc123",
				state: "exited",
				status: "Up 2 hours ago",
				project: "gey-main",
			}),
		);
		expect(container?.state).toBe("exited");
		expect(container && isContainerUp(container)).toBe(false);
	});

	it("skips a container with no project label", async () => {
		expect(await inventoryOf(dockerListLine({ id: "abc123" }))).toEqual([]);
	});
});
