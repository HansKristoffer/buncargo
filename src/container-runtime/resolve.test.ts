import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fakeBinary, useTempDirs } from "../core/test-env.testing";
import {
	containerRuntimeCandidates,
	containerRuntimeForEnv,
	resolveContainerRuntime,
	resolveContainerRuntimeBinary,
	resolveContainerRuntimeSelection,
} from "./resolve";

describe("resolveContainerRuntimeSelection", () => {
	it("defaults to docker so existing projects are untouched", () => {
		expect(resolveContainerRuntimeSelection({ env: {} })).toBe("docker");
	});

	it("reads config.docker.runtime", () => {
		expect(
			resolveContainerRuntimeSelection({
				docker: { runtime: "apple" },
				env: {},
			}),
		).toBe("apple");
	});

	it("lets the environment override the config", () => {
		expect(
			resolveContainerRuntimeSelection({
				docker: { runtime: "apple" },
				env: { BUNCARGO_CONTAINER_RUNTIME: "docker" },
			}),
		).toBe("docker");
	});

	it("lets the flag override the environment", () => {
		expect(
			resolveContainerRuntimeSelection({
				flag: "auto",
				docker: { runtime: "apple" },
				env: { BUNCARGO_CONTAINER_RUNTIME: "docker" },
			}),
		).toBe("auto");
	});

	it("ignores an empty environment value", () => {
		expect(
			resolveContainerRuntimeSelection({
				docker: { runtime: "apple" },
				env: { BUNCARGO_CONTAINER_RUNTIME: "  " },
			}),
		).toBe("apple");
	});

	it("names the source when a value is invalid", () => {
		expect(() =>
			resolveContainerRuntimeSelection({ flag: "podman", env: {} }),
		).toThrow(/--runtime "podman" is invalid/);
		expect(() =>
			resolveContainerRuntimeSelection({
				env: { BUNCARGO_CONTAINER_RUNTIME: "podman" },
			}),
		).toThrow(/BUNCARGO_CONTAINER_RUNTIME "podman" is invalid/);
	});
});

describe("resolveContainerRuntime", () => {
	it("returns the named backend without probing it", () => {
		expect(resolveContainerRuntime({ flag: "docker", env: {} }).name).toBe(
			"docker",
		);
		expect(resolveContainerRuntime({ flag: "apple", env: {} }).name).toBe(
			"apple",
		);
	});

	it("picks Apple under auto whenever it is installed, running or not", () => {
		// After a reboot Apple's service is down.
		expect(
			resolveContainerRuntime({
				flag: "auto",
				env: {},
				appleInstalled: () => true,
			}).name,
		).toBe("apple");
	});

	it("picks docker under auto when Apple is not installed", () => {
		expect(
			resolveContainerRuntime({
				flag: "auto",
				env: {},
				appleInstalled: () => false,
			}).name,
		).toBe("docker");
	});
});

describe("resolveContainerRuntimeBinary", () => {
	it("is undefined when nothing overrides the PATH lookup", () => {
		expect(resolveContainerRuntimeBinary({ env: {} })).toBeUndefined();
	});

	it("reads the environment override", () => {
		// Any real path will do; the getter rejects one that does not exist.
		expect(
			resolveContainerRuntimeBinary({
				env: { BUNCARGO_CONTAINER_BINARY: process.execPath },
			}),
		).toBe(process.execPath);
	});

	it("rejects an override pointing nowhere", () => {
		expect(() =>
			resolveContainerRuntimeBinary({
				env: { BUNCARGO_CONTAINER_BINARY: "/nope/docker" },
			}),
		).toThrow(/does not exist/);
	});

	it("lets the config pin the binary over a stray export", () => {
		expect(
			resolveContainerRuntimeBinary({
				docker: { binary: "/usr/local/bin/docker" },
				env: { BUNCARGO_CONTAINER_BINARY: "/nope/docker" },
			}),
		).toBe("/usr/local/bin/docker");
	});
});

const tempDir = useTempDirs();

function recordingBinary() {
	const root = tempDir("buncargo-runtime-binary-");
	const log = join(root, "calls.log");
	const binary = fakeBinary(
		root,
		"container",
		`echo "$@" >> '${log}'\nexit 1\n`,
	);
	return {
		binary,
		calls: () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
	};
}

describe("containerRuntimeCandidates", () => {
	/** What the Docker candidate executed while listing. */
	async function dockerListCalls(env: NodeJS.ProcessEnv, calls: () => string) {
		const docker = containerRuntimeCandidates({ env }).find(
			(adapter) => adapter.name === "docker",
		);
		expect(docker).toBeDefined();
		await docker?.containers().catch(() => {
			// Both stubs fail; only which binary ran matters here.
		});
		return calls();
	}

	it("gives the environment's binary only to the runtime the environment names", async () => {
		const { binary, calls } = recordingBinary();
		expect(
			await dockerListCalls(
				{
					BUNCARGO_CONTAINER_RUNTIME: "apple",
					BUNCARGO_CONTAINER_BINARY: binary,
				},
				calls,
			),
		).toBe("");
	});

	it("gives it to Docker when the environment names no runtime", async () => {
		const { binary, calls } = recordingBinary();
		expect(
			await dockerListCalls({ BUNCARGO_CONTAINER_BINARY: binary }, calls),
		).not.toBe("");
	});
});

describe("containerRuntimeForEnv", () => {
	it("rebuilds the runtime an environment resolved, its pinned binary included", async () => {
		const { binary, calls } = recordingBinary();
		const runtime = containerRuntimeForEnv({
			containerRuntime: "docker",
			containerRuntimeBinary: binary,
		});

		expect(runtime.name).toBe("docker");
		await expect(runtime.containers()).rejects.toThrow();
		expect(calls()).not.toBe("");
	});
});
