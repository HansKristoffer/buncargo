import { describe, expect, it } from "bun:test";
import { resolveApps } from "../config/resolve";
import type { PortOwner } from "../core/process/port-owner";
import { freePorts } from "../core/test-env.testing";
import { classifyCliApps, type UnhealthyHolder } from "./port-reuse";

/** A machine where these ports are held. */
const heldBy = (owners: Record<number, PortOwner>) => async () => ({
	owner: (port: number) => owners[port] ?? null,
	isBusy: (port: number) => port in owners,
});
const devServer: PortOwner = { kind: "process", pids: [4242] };
const options = {
	signal: new AbortController().signal,
	context: { root: "/work/shop", projectName: "shop" },
	runtime: undefined,
	skipContainers: true,
	portMode: "offset" as const,
	waitForServer: async () => {},
};

describe("classifyCliApps", () => {
	it("reuses busy healthy apps and starts the rest", async () => {
		const result = await classifyCliApps(
			resolveApps({
				api: {
					port: 3000,
					devCommand: "bun run api",
					healthEndpoint: "/health",
				},
				web: {
					port: 3001,
					devCommand: "bun run web",
				},
			}),
			{ api: 3000, web: 3001 },
			{
				...options,
				readPortOwners: heldBy({ 3000: devServer }),
				waitForServer: async (url) => {
					expect(url).toBe("http://localhost:3000/health");
				},
			},
		);

		expect(Object.keys(result.startApps)).toEqual(["web"]);
		expect(Object.keys(result.reusedApps)).toEqual(["api"]);
	});

	it("throws when a busy app fails its health check", async () => {
		await expect(
			classifyCliApps(
				resolveApps({
					api: {
						port: 3000,
						devCommand: "bun run api",
						healthEndpoint: "/health",
					},
				}),
				{ api: 3000 },
				{
					...options,
					readPortOwners: heldBy({ 3000: devServer }),
					waitForServer: async () => {
						throw new Error("unhealthy");
					},
					inspectHolder: async () => undefined,
				},
			),
		).rejects.toThrow(
			'App "api" is already listening on port 3000, but failed health check at http://localhost:3000/health. Stop the existing process or free the port before reusing it.',
		);
	});

	const unhealthyWeb = (holder: UnhealthyHolder) =>
		classifyCliApps(
			resolveApps({
				web: { port: 4321, devCommand: "bun run dev", healthEndpoint: "/" },
			}),
			{ web: 4321 },
			{
				...options,
				readPortOwners: heldBy({ 4321: devServer }),
				waitForServer: async () => {
					throw new Error("unhealthy");
				},
				inspectHolder: async () => holder,
			},
		);

	it("starts an unhealthy app once its leftover holder was stopped", async () => {
		const result = await unhealthyWeb("stopped");

		expect(Object.keys(result.startApps)).toEqual(["web"]);
		expect(Object.keys(result.reusedApps)).toEqual([]);
		expect(result.unhealthy).toEqual([]);
		// It still lists the server that was just stopped.
		expect(result.portOwners).toBeUndefined();
	});

	it("reports an unhealthy app a sibling run serves", async () => {
		const result = await unhealthyWeb({ detached: true });

		expect(Object.keys(result.reusedApps)).toEqual(["web"]);
		expect(result.unhealthy).toEqual([
			{
				name: "web",
				port: 4321,
				url: "http://localhost:4321/",
				detached: true,
			},
		]);
	});

	it("still throws when the unhealthy holder is not this checkout's", async () => {
		await expect(unhealthyWeb(undefined)).rejects.toThrow(
			'App "web" is already listening on port 4321',
		);
	});

	it("refuses to reuse a port owned by another compose project", async () => {
		await expect(
			classifyCliApps(
				resolveApps({
					api: {
						port: 3000,
						devCommand: "bun run api",
						healthEndpoint: "/health",
					},
				}),
				{ api: 3000 },
				{
					...options,
					readPortOwners: heldBy({
						3000: {
							kind: "container",
							container: {
								id: "c1",
								name: "other-api-1",
								composeProject: "other",
							},
						},
					}),
				},
			),
		).rejects.toThrow(
			'App "api" cannot use port 3000: port 3000 held by container other-api-1 (project other).',
		);
	});

	it("falls back to inferred reuse when no health endpoint exists", async () => {
		const result = await classifyCliApps(
			resolveApps({
				api: {
					port: 3000,
					devCommand: "bun run api",
				},
			}),
			{ api: 3000 },
			{ ...options, readPortOwners: heldBy({ 3000: devServer }) },
		);

		expect(Object.keys(result.startApps)).toEqual([]);
		expect(Object.keys(result.reusedApps)).toEqual(["api"]);
		expect(result.inferredReuseNames).toEqual(["api"]);
	});

	it("includes allocatedExtraPorts in the classification snapshot", async () => {
		const [appPort, extraPort] = freePorts(2);
		const listener = Bun.listen({
			hostname: "127.0.0.1",
			port: extraPort,
			socket: { data() {} },
		});
		try {
			const result = await classifyCliApps(
				resolveApps({
					firebase: {
						port: appPort,
						extraPorts: [extraPort],
						devCommand: "bun run firebase",
					},
				}),
				{ firebase: appPort },
				options,
			);
			expect(Object.keys(result.startApps)).toEqual(["firebase"]);
			expect(result.portOwners?.isBusy(appPort)).toBe(false);
			expect(result.portOwners?.isBusy(extraPort)).toBe(true);
		} finally {
			listener.stop(true);
		}
	});
});
