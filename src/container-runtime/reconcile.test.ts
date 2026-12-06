import { describe, expect, it } from "bun:test";
import { resolveService } from "../config/resolve";
import { serviceHashEnv } from "../docker-compose/interpolate";
import type { ComposeDocument } from "../types";
import { ensureServicesRunning } from "./ensure-services";
import { fakeRuntime, runtimeContainer } from "./fake-runtime.testing";
import type {
	ContainerRuntimeAdapter,
	ContainerUpRequest,
	RuntimeContainer,
} from "./types";

function harness(overrides: Partial<ContainerRuntimeAdapter> = {}) {
	const states = new Map<string, RuntimeContainer>();
	const requests: ContainerUpRequest[] = [];
	const runtime = fakeRuntime({
		containers: async () => [...states.values()],
		up: async (request: ContainerUpRequest) => {
			requests.push(request);
			for (const service of request.serviceNames) {
				const serviceHash = request.envVars[serviceHashEnv(service)];
				states.set(
					service,
					runtimeContainer({
						labels: {
							project: request.projectName,
							service,
							...(serviceHash ? { serviceHash } : {}),
						},
					}),
				);
			}
		},
		...overrides,
	});
	return {
		states,
		requests,
		run: (
			model: ComposeDocument,
			selected: string[],
			envVars: Record<string, string> = {},
		) =>
			ensureServicesRunning({
				runtime,
				root: "/repo",
				projectName: "demo",
				projectPrefix: "demo",
				model,
				ports: {},
				envVars,
				services: Object.fromEntries(
					selected.map((name) => [
						name,
						resolveService(name, { port: 5432, healthCheck: false }),
					]),
				),
				wait: false,
				verbose: false,
			}),
	};
}

/**
 * `docker compose up` on an unchanged stack still costs most of a second, and
 * `bun dev` is run constantly. The stack hash is what makes skipping it safe:
 * it covers the interpolated definition of every selected service, so anything
 * that would change a container changes it too.
 */
describe("warm per-service reconciliation", () => {
	it("retains shared service identity when selection expands or contracts", async () => {
		const { run, requests } = harness();
		const model = {
			services: { db: { image: "postgres:16" }, cache: { image: "redis:7" } },
		};
		await run(model, ["db"]);
		const dbHash = requests[0]?.envVars[serviceHashEnv("db")];
		expect(dbHash).toMatch(/^[a-f0-9]{16}$/);
		await run(model, ["db"]);
		expect(requests).toHaveLength(1);
		await run(model, ["db", "cache"]);
		expect(requests).toHaveLength(2);
		expect(requests[1]?.envVars[serviceHashEnv("db")]).toBe(dbHash);
		await run(model, ["cache"]);
		await run(model, ["db"]);
		expect(requests).toHaveLength(2);
	});

	it("reconciles changes to labels and effective environment", async () => {
		const { run, requests } = harness();
		const model = {
			services: {
				db: {
					image: "postgres:16",
					environment: { MODE: `\${MODE}` },
					labels: { team: "a" },
				},
			},
		};
		await run(model, ["db"], { MODE: "one" });
		await run(model, ["db"], { MODE: "two" });
		await run(
			{ services: { db: { ...model.services.db, labels: { team: "b" } } } },
			["db"],
			{ MODE: "two" },
		);
		expect(requests).toHaveLength(3);
	});
	it("reports a recreate of running containers as a start, and a reuse as none", async () => {
		const { run } = harness();
		const model = (tag: string) => ({
			services: { db: { image: `postgres:${tag}` } },
		});
		expect((await run(model("16"), ["db"])).started).toBe(true);
		expect((await run(model("16"), ["db"])).started).toBe(false);
		// Running, from another config: `up` recreates it.
		expect((await run(model("17"), ["db"])).started).toBe(true);
	});

	it("never claims an unknown dotenv or external build input is unchanged", async () => {
		for (const service of [
			{
				image: "postgres:16",
				environment: { MODE: `\${BUNCARGO_TEST_UNSET_EXTERNAL}` },
			},
			{ image: "postgres:16", env_file: "custom.env" },
			{ image: "postgres:16", build: "." },
		]) {
			const { run, requests } = harness();
			await run({ services: { db: service } }, ["db"]);
			await run({ services: { db: service } }, ["db"]);
			expect(requests).toHaveLength(2);
		}
	});

	// "Cannot compare" must mean reconcile, or an upgrade would leave a project
	// running yesterday's config forever.
	it("reconciles a container created before the label existed", async () => {
		const { run, requests, states } = harness();
		states.set(
			"db",
			runtimeContainer({ labels: { project: "demo", service: "db" } }),
		);
		await run({ services: { db: { image: "postgres:16" } } }, ["db"]);
		expect(requests).toHaveLength(1);
	});

	it("reconciles a matching container that is not running", async () => {
		const { run, requests, states } = harness();
		const model = { services: { db: { image: "postgres:16" } } };
		await run(model, ["db"]);
		const db = states.get("db");
		states.set("db", runtimeContainer({ state: "exited", labels: db?.labels }));
		await run(model, ["db"]);
		expect(requests).toHaveLength(2);
	});

	it("reconciles when the runtime cannot say what is running", async () => {
		const { run, requests } = harness({
			containers: async () => {
				throw new Error("daemon not answering");
			},
		});
		await run({ services: { db: { image: "postgres:16" } } }, ["db"]);
		expect(requests).toHaveLength(1);
	});
});
