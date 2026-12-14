import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { useTempDirs } from "../core/test-env.testing";
import { useFakeDocker } from "./fake-docker.testing";
import {
	listDockerVolumes,
	parseDockerVolumeLine,
	readDockerVolumeSizes,
} from "./volumes";

const fakeDocker = useFakeDocker();
const tempDir = useTempDirs();

describe("listDockerVolumes", () => {
	it("throws when Docker cannot list, rather than answering none", async () => {
		// An empty answer read as "no volume left", which let the sweep retire
		// the claim that names a deleted checkout's volumes.
		const fake = fakeDocker({
			volume: { stderr: "Cannot connect to the Docker daemon", exitCode: 1 },
		});
		await expect(listDockerVolumes(fake.binary)).rejects.toThrow(
			"Cannot connect to the Docker daemon",
		);
	});
});

describe("parseDockerVolumeLine", () => {
	it("reads a named volume and its compose project", () => {
		expect(parseDockerVolumeLine("gey-main_postgres_data\tgey-main")).toEqual({
			name: "gey-main_postgres_data",
			project: "gey-main",
			runtime: "docker",
		});
	});

	it("keeps a named volume with no project, for prune to leave alone", () => {
		expect(parseDockerVolumeLine("some-named-volume\t")).toEqual({
			name: "some-named-volume",
			runtime: "docker",
		});
	});

	it("drops anonymous volumes, which are never a compose file's", () => {
		// A working machine has hundreds of these; listing them buried the
		// handful of named volumes that prune can actually reason about.
		const anonymous = "a".repeat(64);
		expect(parseDockerVolumeLine(`${anonymous}\t`)).toBeNull();
		expect(parseDockerVolumeLine("")).toBeNull();
	});
});

describe("readDockerVolumeSizes", () => {
	it("reads each volume's size in bytes from `docker system df -v`", async () => {
		const volumes = [
			{ Name: "app-a_db", Size: "1.5GB" },
			{ Name: "app-b_db", Size: "2.477kB" },
			{ Name: "empty", Size: "0B" },
			{ Name: "unmeasured", Size: "N/A" },
		];
		const fake = fakeDocker({ system: { stdout: JSON.stringify(volumes) } });
		expect(await readDockerVolumeSizes(fake.binary)).toEqual(
			new Map([
				["app-a_db", 1_500_000_000],
				["app-b_db", 2477],
				["empty", 0],
			]),
		);
	});

	it("queries GET /system/df?type=volume directly over a Unix DOCKER_HOST socket", async () => {
		const dir = tempDir("buncargo-docker-sock-");
		const sock = join(dir, "docker.sock");
		let seenPath = "";
		const server = Bun.serve({
			unix: sock,
			fetch(request) {
				const url = new URL(request.url);
				seenPath = `${url.pathname}${url.search}`;
				return Response.json({
					Volumes: [
						{ Name: "app-a_db", UsageData: { Size: 12345 } },
						{ Name: "app-b_db", UsageData: { Size: -1 } },
					],
				});
			},
		});
		const previousHost = process.env.DOCKER_HOST;
		const previousContext = process.env.DOCKER_CONTEXT;
		process.env.DOCKER_HOST = `unix://${sock}`;
		delete process.env.DOCKER_CONTEXT;
		try {
			expect(await readDockerVolumeSizes()).toEqual(
				new Map([["app-a_db", 12345]]),
			);
			expect(seenPath).toBe("/system/df?type=volume");
		} finally {
			server.stop(true);
			if (previousHost === undefined) delete process.env.DOCKER_HOST;
			else process.env.DOCKER_HOST = previousHost;
			if (previousContext === undefined) delete process.env.DOCKER_CONTEXT;
			else process.env.DOCKER_CONTEXT = previousContext;
		}
	});

	it("throws when Docker cannot answer", async () => {
		const fake = fakeDocker({
			system: { stderr: "Cannot connect to the Docker daemon", exitCode: 1 },
		});
		await expect(readDockerVolumeSizes(fake.binary)).rejects.toThrow(
			"Cannot connect to the Docker daemon",
		);
	});
});
