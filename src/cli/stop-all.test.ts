import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	inventoryContainer,
	recordingRuntime,
} from "../container-runtime/fake-runtime.testing";
import { claimOffset } from "../core/offset-claims";
import { readRemovals } from "../core/removal-log";
import { publishRun } from "../core/run-registry";
import { runEntry } from "../core/run-registry.testing";
import { useTempHome } from "../core/test-env.testing";
import { stopAllBuncargoEnvironments } from "./stop-all";

// The registry and claims decide which stacks are this user's, so they come
// from a home of each test's own; the runtimes are stubs.
const home = useTempHome();

function container(
	project: string,
	root: string,
	service: string,
	runtime: "docker" | "apple" = "docker",
) {
	const id = `${project}-${service}`;
	return inventoryContainer({
		id,
		project,
		root,
		service,
		runtime,
		state: "exited",
	});
}

function claim(projectName: string, root: string) {
	claimOffset({ root, offset: 100, ports: [], projectName });
}

describe("dev --down --all", () => {
	it("removes every stack of this user's once, through the runtime that listed it, stopped ones included", async () => {
		claim("gey-main", "/repo");
		claim("lullu-wt", "/wt");
		await publishRun(
			runEntry({
				projectPrefix: "gey",
				projectName: "gey-apple",
				root: "/apple",
			}),
		);
		const docker = recordingRuntime([
			container("gey-main", "/repo", "postgres"),
			container("gey-main", "/repo", "redis"),
			container("lullu-wt", "/wt", "postgres"),
		]);
		const apple = recordingRuntime(
			[container("gey-apple", "/apple", "postgres", "apple")],
			[],
			"apple",
		);

		await stopAllBuncargoEnvironments([docker.runtime, apple.runtime]);

		expect(
			docker.downs.map((request) => [request.projectName, request.root]),
		).toEqual([
			["gey-main", "/repo"],
			["lullu-wt", "/wt"],
		]);
		expect(apple.downs.map((request) => request.projectName)).toEqual([
			"gey-apple",
		]);
		expect(docker.downs[0]).toMatchObject({ verbose: false });
		// Each recorded, so the runs that used them can say who took them.
		expect(
			readRemovals().map((record) => [record.projectName, record.runtime]),
		).toEqual([
			["gey-main", "docker"],
			["lullu-wt", "docker"],
			["gey-apple", "apple"],
		]);
	});

	it("leaves stacks no run or claim of this user's names", async () => {
		// Another user's stacks on a shared daemon, or ones whose state was wiped.
		claim("gey-main", "/repo");
		claim("gey-other", "/somewhere-else");
		const docker = recordingRuntime([
			container("gey-main", "/repo", "postgres"),
			container("gey-other", "/home/runner/work", "postgres"),
		]);
		const apple = recordingRuntime(
			[container("theirs", "/home/runner/apple", "postgres", "apple")],
			[],
			"apple",
		);

		await stopAllBuncargoEnvironments([docker.runtime, apple.runtime]);

		expect(docker.downs.map((request) => request.projectName)).toEqual([
			"gey-main",
		]);
		expect(apple.downs).toEqual([]);
	});

	it("removes nothing when the registry cannot be read", async () => {
		mkdirSync(join(home(), ".buncargo"), { recursive: true });
		writeFileSync(join(home(), ".buncargo", "runs.json"), "{ not json");
		claim("gey-main", "/repo");
		const docker = recordingRuntime([
			container("gey-main", "/repo", "postgres"),
		]);
		await expect(stopAllBuncargoEnvironments([docker.runtime])).rejects.toThrow(
			/nothing was removed/,
		);
		expect(docker.downs).toEqual([]);
	});

	it("does nothing without a runtime or without containers", async () => {
		const docker = recordingRuntime([]);
		await stopAllBuncargoEnvironments([]);
		await stopAllBuncargoEnvironments([docker.runtime]);
		expect(docker.downs).toEqual([]);
	});
});
