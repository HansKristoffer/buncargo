import { describe, expect, it } from "bun:test";
import {
	buncargoContainersOn,
	containerPortOwners,
	probeContainerPort,
	projectServiceStates,
} from "../container-runtime/containers";
import type { AppleCliResult, AppleContainerCli } from "./cli";
import {
	appleContainers,
	formatPublishedPorts,
	parseAppleContainers,
} from "./status";

const LS_JSON = JSON.stringify([
	{
		status: "running",
		configuration: {
			id: "gey-main-postgres",
			hostname: "gey-main-postgres",
			labels: {
				"buncargo.project": "gey-main",
				"buncargo.root": "/repo",
				"buncargo.worktree": "",
				"buncargo.service": "postgres",
			},
			publishedPorts: [
				{
					hostAddress: "0.0.0.0",
					hostPort: 5433,
					containerPort: 5432,
					protocol: "tcp",
				},
			],
		},
	},
	{
		status: { state: "stopped" },
		configuration: {
			id: "gey-main-redis",
			labels: {
				"buncargo.project": "gey-main",
				"buncargo.service": "redis",
			},
			publishedPorts: [],
		},
	},
	{
		status: "running",
		configuration: { id: "someone-elses-thing", labels: {} },
	},
]);

function stubCli(stdout: string, ok = true): AppleContainerCli {
	const result: AppleCliResult = {
		ok,
		exitCode: ok ? 0 : 1,
		stdout,
		stderr: "",
	};
	return {
		binary: "container",
		found: true,
		run: () => result,
		runAsync: async () => result,
	};
}

/** Apple's listing over `cli`, as the runtime-neutral readers take it. */
function listing(cli: AppleContainerCli) {
	return {
		name: "apple" as const,
		containers: (signal?: AbortSignal) => appleContainers(cli, signal),
	};
}

async function ownerOf(cli: AppleContainerCli, port: number) {
	return (await containerPortOwners(listing(cli))).get(port);
}

describe("parseAppleContainers", () => {
	it("reads id, state, labels and ports", () => {
		const containers = parseAppleContainers(LS_JSON) ?? [];

		expect(containers).toHaveLength(3);
		expect(containers[0]).toMatchObject({
			id: "gey-main-postgres",
			state: "running",
			runtimeState: "running",
			labels: { project: "gey-main", root: "/repo", service: "postgres" },
			ports: [5433],
			targetPorts: { 5433: 5432 },
			portsText: "0.0.0.0:5433->5432/tcp",
		});
	});

	it("reads the object form of status", () => {
		expect(parseAppleContainers(LS_JSON)?.[1]?.runtimeState).toBe("stopped");
	});

	it("accepts string port entries", () => {
		const [container] =
			parseAppleContainers(
				JSON.stringify([
					{ id: "x", status: "running", ports: ["0.0.0.0:8080:80/tcp"] },
				]),
			) ?? [];
		expect(container?.ports).toEqual([8080]);
		expect(container?.portsText).toBe("0.0.0.0:8080->80/tcp");
	});

	it("returns nothing for empty output, and no inventory for output that is not JSON", () => {
		expect(parseAppleContainers("")).toEqual([]);
		expect(parseAppleContainers("not json")).toBeUndefined();
	});

	it("skips entries with no id rather than inventing one", () => {
		expect(
			parseAppleContainers(JSON.stringify([{ status: "running" }])),
		).toEqual([]);
	});
});

describe("formatPublishedPorts", () => {
	it("renders the docker-style mapping the CLI prints", () => {
		expect(
			formatPublishedPorts([
				{ hostAddress: "0.0.0.0", hostPort: 5433, containerPort: 5432 },
			]),
		).toBe("0.0.0.0:5433->5432/tcp");
	});
});

describe("Apple's buncargo containers", () => {
	it("keeps only buncargo-labeled containers", async () => {
		const containers = await buncargoContainersOn(listing(stubCli(LS_JSON)));

		expect(containers.map((item) => item.service)).toEqual([
			"postgres",
			"redis",
		]);
		expect(containers[0]?.runtime).toBe("apple");
		expect(containers[0]?.ports).toBe("0.0.0.0:5433->5432/tcp");
	});

	it("throws when the runtime cannot answer, rather than reporting no containers", async () => {
		// The sweep retires records only for runtimes that answered, so "down"
		// must never look like "empty".
		await expect(
			buncargoContainersOn(listing(stubCli("", false))),
		).rejects.toThrow();
	});

	it("throws on output that is not JSON, rather than reporting no containers", async () => {
		await expect(
			buncargoContainersOn(listing(stubCli("Error: XPC timeout"))),
		).rejects.toThrow(/not JSON/);
	});
});

describe("Apple's project service states", () => {
	it("reports each labeled service's state for the project only", async () => {
		const states = await projectServiceStates(
			listing(stubCli(LS_JSON)),
			"gey-main",
		);

		expect(states.map((state) => [state.service, state.serving])).toEqual([
			["postgres", true],
			["redis", false],
		]);
		expect(
			await projectServiceStates(listing(stubCli(LS_JSON)), "other"),
		).toEqual([]);
	});

	it("throws when the runtime cannot answer: an empty project is a removal the watch reports", async () => {
		await expect(
			projectServiceStates(listing(stubCli("", false)), "gey-main"),
		).rejects.toThrow();
		await expect(
			projectServiceStates(listing(stubCli("not json")), "gey-main"),
		).rejects.toThrow(/not JSON/);
		expect(
			await projectServiceStates(listing(stubCli("[]")), "gey-main"),
		).toEqual([]);
	});
});

describe("Apple's port owners", () => {
	it("finds a running container publishing the host port", async () => {
		expect(await ownerOf(stubCli(LS_JSON), 5433)).toEqual({
			id: "gey-main-postgres",
			name: "gey-main-postgres",
			composeProject: "gey-main",
			root: "/repo",
			runtime: "apple",
		});
	});

	it("ignores the container port and unknown ports", async () => {
		expect(await ownerOf(stubCli(LS_JSON), 5432)).toBeUndefined();
		expect(await ownerOf(stubCli(LS_JSON), 9999)).toBeUndefined();
	});
});

/** `ls` output in the 1.3 shape: state, networks and `proto` under their keys. */
function liveRecord(options: {
	state?: string;
	address?: string;
	ports: Record<string, unknown>[];
}): string {
	return JSON.stringify([
		{
			status: {
				state: options.state ?? "running",
				networks: options.address
					? [{ ipv4Address: `${options.address}/24`, network: "default" }]
					: [],
			},
			configuration: {
				id: "gey-main-api",
				labels: {
					"buncargo.project": "gey-main",
					"buncargo.service": "api",
				},
				publishedPorts: options.ports,
			},
		},
	]);
}

describe("the 1.3 ls shape", () => {
	it("reads the container address, proto and port ranges", () => {
		const [container] =
			parseAppleContainers(
				liveRecord({
					address: "192.168.64.5",
					ports: [
						{ hostPort: 7000, containerPort: 7000, proto: "udp", count: 3 },
					],
				}),
			) ?? [];
		expect(container?.address).toBe("192.168.64.5");
		expect(container?.ports).toEqual([7000, 7001, 7002]);
		expect(container?.portsText).toBe("0.0.0.0:7000->7000/udp");
	});

	it("counts every port of a published range as owned", async () => {
		const cli = stubCli(
			liveRecord({
				address: "192.168.64.5",
				ports: [{ hostPort: 7000, containerPort: 7000, count: 3 }],
			}),
		);
		expect((await ownerOf(cli, 7002))?.id).toBe("gey-main-api");
		expect(await ownerOf(cli, 7003)).toBeUndefined();
	});
});

describe("probing a port at Apple's container address", () => {
	const request = {
		projectName: "gey-main",
		serviceName: "api",
		hostPort: 18080,
		timeoutMs: 1000,
	};
	const probe = (cli: AppleContainerCli) =>
		probeContainerPort(listing(cli), request);

	it("connects to the container port at the container's address", async () => {
		// A local listener stands in for the service inside the container.
		const server = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: { data() {} },
		});
		try {
			const cli = stubCli(
				liveRecord({
					address: "127.0.0.1",
					ports: [{ hostPort: 18080, containerPort: server.port }],
				}),
			);
			expect(await probe(cli)).toBe(true);
		} finally {
			server.stop(true);
		}
	});

	it("is false when nothing listens behind the published port", async () => {
		const server = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: { data() {} },
		});
		const port = server.port;
		server.stop(true);

		const cli = stubCli(
			liveRecord({
				address: "127.0.0.1",
				ports: [{ hostPort: 18080, containerPort: port }],
			}),
		);

		expect(await probe(cli)).toBe(false);
	});

	it("is false for a stopped container or one with no address", async () => {
		const ports = [{ hostPort: 18080, containerPort: 1 }];
		expect(
			await probe(
				stubCli(liveRecord({ state: "stopped", address: "127.0.0.1", ports })),
			),
		).toBe(false);
		expect(await probe(stubCli(liveRecord({ ports })))).toBe(false);
	});
});
