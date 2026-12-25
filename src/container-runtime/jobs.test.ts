import { describe, expect, it } from "bun:test";
import { validateConfig } from "../config";
import {
	resolveApps,
	resolveService,
	resolveServices,
} from "../config/resolve";
import { fixedBackoff } from "../core/deadline";
import { buildComposeModel } from "../docker-compose";
import { planStart } from "../planning";
import type { ServiceConfig } from "../types";
import { ensureServicesRunning } from "./ensure-services";
import {
	fakeAppleRuntime,
	fakeRuntime,
	runtimeContainer,
} from "./fake-runtime.testing";
import { pollServiceReadiness, waitForService } from "./readiness";
import type { ContainerRuntimeAdapter, ServiceDiagnosis } from "./types";

const declaredJob: ServiceConfig = {
	kind: "job",
	rerun: "always",
	healthTimeout: 200,
	docker: { image: "alpine:3.21.3", command: ["sh", "-c", "exit 0"] },
};
const job = resolveService("init", declaredJob);

/** The job's container moves through `states`, one per listing. */
function runtime(states: ServiceDiagnosis[]): ContainerRuntimeAdapter {
	let current: ServiceDiagnosis | undefined = states[0];
	return fakeRuntime({
		containers: async () => {
			current = states.length > 1 ? states.shift() : states[0];
			if (!current) return [];
			return [
				runtimeContainer({
					state: current.state,
					...(current.exitCode === undefined
						? {}
						: { exitCode: current.exitCode }),
					labels: { project: "fixture", service: "init" },
				}),
			];
		},
		logs: async () => current?.logTail ?? "",
	});
}

it("waits for successful completion, not merely a running job", async () => {
	const states = [
		{ state: "running", logTail: "" },
		{ state: "exited", exitCode: 0, logTail: "initialized" },
	];
	await pollServiceReadiness("init", job, undefined, {
		runtime: runtime(states),
		projectName: "fixture",
		backoff: fixedBackoff(1),
	});
	expect(states).toHaveLength(1);
	const model = buildComposeModel({ init: job });
	expect(model.services.init?.ports).toEqual([]);
	expect(model.services.init?.restart).toBe("no");
});

it("reads completion through the shared state words, not Docker's alone", async () => {
	for (const state of ["Exited", "stopped"]) {
		await pollServiceReadiness("init", job, undefined, {
			runtime: runtime([{ state, exitCode: 0, logTail: "" }]),
			projectName: "fixture",
			backoff: fixedBackoff(1),
		});
	}
});

it("fails with job exit details and log output", async () => {
	await expect(
		waitForService("init", job, undefined, {
			runtime: runtime([
				{ state: "exited", exitCode: 7, logTail: "replica setup failed" },
			]),
			projectName: "fixture",
		}),
	).rejects.toThrow("replica setup failed");
});

it("a still-running job times out and cancellation interrupts polling", async () => {
	await expect(
		pollServiceReadiness("init", { ...job, healthTimeout: 10 }, undefined, {
			runtime: runtime([{ state: "running", logTail: "" }]),
			projectName: "fixture",
			backoff: fixedBackoff(1),
		}),
	).rejects.toThrow("did not become ready");
	await expect(
		waitForService("init", job, undefined, {
			runtime: runtime([]),
			projectName: "fixture",
			signal: AbortSignal.abort(new Error("cancelled")),
		}),
	).rejects.toThrow("cancelled");
});

it("rejects unsupported Apple completion before invoking its daemon", async () => {
	let mutated = false;
	const adapter = fakeAppleRuntime({
		ensureRunning: async () => {
			mutated = true;
		},
	});
	await expect(
		ensureServicesRunning({
			runtime: adapter,
			root: "/tmp",
			projectName: "fixture",
			projectPrefix: "fixture",
			services: { init: job },
			ports: {},
			envVars: {},
			model: buildComposeModel({ init: job }),
		}),
	).rejects.toThrow("cannot verify finite job exit codes");
	expect(mutated).toBe(false);
});

it("rejects phase inversions before startup", () => {
	expect(() =>
		planStart(
			resolveApps({
				api: { port: 3000, devCommand: false, requiredServices: ["db"] },
			}),
			resolveServices({
				db: {
					port: 5432,
					docker: { image: "postgres:17", depends_on: ["sync"] },
				},
				sync: { port: 8080, afterPreparation: true },
			}),
			{},
		),
	).toThrow("afterPreparation");
});

it.each<[ServiceConfig, string]>([
	[
		{ ...declaredJob, port: 3000 } as unknown as ServiceConfig,
		'Job "init" cannot set port',
	],
	[
		{ ...declaredJob, rerun: undefined } as unknown as ServiceConfig,
		'Job "init" must explicitly set rerun: "always"',
	],
	[
		{ ...declaredJob, docker: { image: "alpine", restart: "always" } },
		'Job "init" cannot have a restart policy',
	],
])("rejects a malformed job: %#", (init, error) => {
	expect(
		validateConfig({ projectPrefix: "invalid", services: { init } }),
	).toEqual([error]);
});

it("rejects a worker with a port", () => {
	expect(
		validateConfig({
			projectPrefix: "worker",
			services: {},
			apps: { jobs: { kind: "worker", port: 3000, devCommand: "run" } },
		}),
	).toEqual(['Worker "jobs" cannot set port']);
});

describe("dependencies of unselected infrastructure", () => {
	const db = (depends_on: unknown) =>
		({ docker: { image: "postgres", depends_on } }) as ServiceConfig;

	it.each<[string, Record<string, ServiceConfig>]>([
		[
			'Service "db" requires completion of "init", which must declare kind: "job"',
			{
				db: db({ init: { condition: "service_completed_successfully" } }),
				init: { docker: { image: "alpine" } },
			},
		],
		[
			'Service "db" requires health from job "init"; use service_completed_successfully',
			{
				db: db({ init: { condition: "service_healthy" } }),
				init: declaredJob,
			},
		],
		[
			'Circular Compose dependency at service "db"',
			{
				db: db(["init"]),
				init: {
					...declaredJob,
					docker: { image: "alpine", depends_on: ["db"] },
				},
			},
		],
		[
			'Service "db" depends on unknown Compose service "missing"',
			{ db: db({ missing: { condition: "service_started" } }) },
		],
		['Service "db" has malformed Compose depends_on', { db: db(42) }],
	])("%s", (error, services) => {
		expect(
			validateConfig({
				projectPrefix: "fixture",
				services,
				apps: { marketing: { port: 3000, devCommand: false } },
			}),
		).toEqual([error]);
	});
});
