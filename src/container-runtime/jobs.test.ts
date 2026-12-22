import { expect, it } from "bun:test";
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

it("rejects phase inversions and malformed worker/job endpoints before startup", () => {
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
	for (const service of [
		{ ...declaredJob, port: 3000 },
		{ ...declaredJob, rerun: undefined },
		{ ...declaredJob, docker: { image: "alpine", restart: "always" } },
	])
		expect(
			validateConfig({ projectPrefix: "invalid", services: { init: service } })
				.length,
		).toBeGreaterThan(0);
	expect(
		validateConfig({
			projectPrefix: "worker",
			services: {},
			apps: { jobs: { kind: "worker", port: 3000, devCommand: "run" } },
		}).length,
	).toBeGreaterThan(0);
});

it("validates completion references and cycles even in unselected infrastructure", () => {
	for (const services of [
		{
			db: {
				docker: {
					image: "postgres",
					depends_on: { init: { condition: "service_completed_successfully" } },
				},
			},
			init: { docker: { image: "alpine" } },
		},
		{
			db: {
				docker: {
					image: "postgres",
					depends_on: { init: { condition: "service_healthy" } },
				},
			},
			init: job,
		},
		{
			db: { docker: { image: "postgres", depends_on: ["init"] } },
			init: { ...job, docker: { image: "alpine", depends_on: ["db"] } },
		},
		{
			db: {
				docker: {
					image: "postgres",
					depends_on: { missing: { condition: "service_started" } },
				},
			},
		},
		{ db: { docker: { image: "postgres", depends_on: 42 } } },
	]) {
		expect(
			validateConfig({
				projectPrefix: "fixture",
				services,
				apps: { marketing: { port: 3000, devCommand: false } },
			}).length,
		).toBeGreaterThan(0);
	}
});
