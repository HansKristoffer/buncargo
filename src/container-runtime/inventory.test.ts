import { describe, expect, it } from "bun:test";
import type { BuncargoContainer } from "../types";
import { isContainerUp, manualDownCommand } from "./inventory";

const db = { id: "app-db", service: "db" } as BuncargoContainer;
const cache = { id: "app-cache", service: "cache" } as BuncargoContainer;

describe("manualDownCommand", () => {
	it("names the command each runtime removes a stack with, volumes kept", () => {
		expect(
			manualDownCommand({
				projectName: "app",
				runtime: "docker",
				containers: [db, cache],
			}),
		).toBe("docker compose -p app down");
		expect(
			manualDownCommand({
				projectName: "app",
				runtime: "apple",
				containers: [db, cache],
			}),
		).toBe("container delete --force app-db app-cache");
	});
});

describe("isContainerUp", () => {
	const base = {
		id: "a",
		name: "a",
		ports: "",
		project: "p",
		root: "/r",
		worktree: "",
		service: "postgres",
	};

	it("counts a paused or restarting container as up, since it holds its ports and its stack", () => {
		// Reading it as stopped would let the sweep call the stack abandoned and
		// the allocator hand its ports to another checkout.
		expect(isContainerUp({ ...base, state: "paused", status: "Paused" })).toBe(
			true,
		);
		expect(
			isContainerUp({
				...base,
				state: "restarting",
				status: "Restarting (1) 2 seconds ago",
			}),
		).toBe(true);
	});
});
