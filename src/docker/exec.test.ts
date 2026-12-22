import { describe, expect, it } from "bun:test";
import { resolveServices } from "../config/resolve";
import { waitForAllServices } from "../container-runtime/readiness";
import { until } from "../core/test-env.testing";
import { dockerRuntimeAdapter } from "./adapter";
import { type FakeDockerReply, useFakeDocker } from "./fake-docker.testing";

const docker = useFakeDocker();

/**
 * A `docker` whose container lookup answers `lookup` (one id by default) and
 * whose `exec` answers `exec`. Compose answers nothing: a probe never uses it.
 */
function fixture(lookup: FakeDockerReply = {}, exec: FakeDockerReply = {}) {
	const fake = docker({
		"ps {{.ID}}": { stdout: "abcdef123456\n", ...lookup },
		exec,
	});
	return {
		...fake,
		runtime: dockerRuntimeAdapter({ binary: fake.binary }),
		/** The exec probe's pid, once it has started. */
		async execPid() {
			await until(() => fake.calls().some((args) => args[0] === "exec"), {
				what: "the exec probe to start",
			});
			return fake.pidOf("exec");
		},
	};
}

describe("Docker service probes", () => {
	it("checks a cold service without Compose or an already-healthy runtime snapshot", async () => {
		const { root, runtime, calls } = fixture();
		// Exercise the `docker exec` readiness fallback explicitly (Docker's
		// default `hostPortProbe: true` uses host-side wire probes for Postgres).
		const execOnlyRuntime = {
			...runtime,
			capabilities: { ...runtime.capabilities, hostPortProbe: false },
		};
		await waitForAllServices(
			resolveServices({
				db: {
					port: 5432,
					serviceName: "postgres",
					healthCheck: "pg_isready",
					healthTimeout: 2000,
				},
			}),
			{ db: 10232 },
			{
				runtime: execOnlyRuntime,
				projectName: "new-worktree",
				root,
				healthyServices: new Set(),
				verbose: false,
			},
		);
		expect(calls()).toEqual([
			[
				"ps",
				"--filter",
				"label=com.docker.compose.project=new-worktree",
				"--filter",
				"label=com.docker.compose.service=postgres",
				"--filter",
				"label=com.docker.compose.oneoff=False",
				"--filter",
				"label=com.docker.compose.container-number=1",
				"--format",
				"{{.ID}}",
			],
			[
				"exec",
				"abcdef123456",
				"pg_isready",
				"-h",
				"127.0.0.1",
				"-U",
				"postgres",
			],
		]);
	});

	it("preserves argv and re-resolves a recreated container", async () => {
		const { root, runtime, setReplies, calls } = fixture();
		const request = {
			root,
			projectName: "demo",
			serviceName: "cache",
			command: ["redis-cli", "literal argument", "$(not-a-shell)"],
		};
		expect(await runtime.exec(request)).toBe(true);
		setReplies({ "ps {{.ID}}": { stdout: "123456abcdef\n" } });
		expect(await runtime.exec(request)).toBe(true);
		expect(calls().filter((args) => args[0] === "exec")).toEqual([
			["exec", "abcdef123456", ...request.command],
			["exec", "123456abcdef", ...request.command],
		]);
	});

	for (const lookup of [
		{ stdout: "" },
		{ stdout: "abcdef123456\n123456abcdef\n" },
		{ exitCode: 1 },
	]) {
		it(`never executes with a missing, ambiguous or failed lookup ${JSON.stringify(lookup)}`, async () => {
			const { root, runtime, calls } = fixture(lookup);
			expect(
				await runtime.exec({
					root,
					projectName: "demo",
					serviceName: "db",
					command: ["pg_isready"],
				}),
			).toBe(false);
			expect(calls()).toHaveLength(1);
		});
	}

	it("treats a failing probe as not ready", async () => {
		const { root, runtime } = fixture({}, { exitCode: 1 });
		expect(
			await runtime.exec({
				root,
				projectName: "demo",
				serviceName: "db",
				command: ["pg_isready"],
			}),
		).toBe(false);
	});

	it("shares the timeout between lookup and exec and leaves no probe process", async () => {
		// Each step fits the budget alone; together they overrun it.
		const { root, runtime, calls, pidOf } = fixture(
			{ delayMs: 400 },
			{ delayMs: 900 },
		);
		expect(
			await runtime.exec({
				root,
				projectName: "demo",
				serviceName: "db",
				command: ["pg_isready"],
				timeoutMs: 1200,
			}),
		).toBe(false);
		// On a busy machine the lookup alone may use up the budget: then there is
		// no exec to have left behind.
		if (calls().some(([command]) => command === "exec")) {
			const pid = pidOf("exec");
			expect(() => process.kill(pid, 0)).toThrow();
		}
	});

	it("cancels an in-flight exec and waits for its process to exit", async () => {
		const { root, runtime, execPid } = fixture({}, { delayMs: 5000 });
		const controller = new AbortController();
		const outcome = runtime
			.exec({
				root,
				projectName: "demo",
				serviceName: "db",
				command: ["pg_isready"],
				signal: controller.signal,
			})
			.catch((error: unknown) => error);
		try {
			// Aborted once the exec exists: a fixed timer can fire during the
			// lookup under suite load and never test the exec's cleanup.
			const pid = await execPid();
			controller.abort(new Error("cancel probe"));
			expect(await outcome).toMatchObject({ message: "cancel probe" });
			expect(() => process.kill(pid, 0)).toThrow();
		} finally {
			controller.abort();
			await outcome;
		}
	});
});
