import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { appleContainerRuntimeAdapter } from "../apple-container/adapter";
import { fakeBinary, until, useTempDirs } from "../core/test-env.testing";
import { dockerRuntimeAdapter } from "../docker/adapter";

/** Real disposable CLIs exercise cancellation across the adapter/executor seam. */
for (const name of ["docker", "apple"] as const) {
	describe(`${name} asynchronous runtime operations`, () => {
		const tempDir = useTempDirs();

		function fixture() {
			const root = tempDir("buncargo-runtime-");
			const pidFile = join(root, "pid");
			const quote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;
			const binary = fakeBinary(
				root,
				"runtime with spaces.ts",
				`printf '%s' "$$" > ${quote(pidFile)}
if [ "$1" = "ls" ]; then printf '[]'; exit 0; fi
exec ${quote(process.execPath)} -e 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'
`,
			);
			const runtime =
				name === "docker"
					? dockerRuntimeAdapter({ binary })
					: appleContainerRuntimeAdapter({ binary });
			return { root, runtime, pidFile };
		}

		it("bounds an in-container probe and kills the CLI process", async () => {
			const { runtime, pidFile } = fixture();
			const start = performance.now();
			const ready = await runtime.exec({
				projectName: "demo",
				serviceName: "db",
				command: ["probe", "literal argument"],
				timeoutMs: 500,
			});
			expect(ready).toBe(false);
			expect(performance.now() - start).toBeLessThan(1500);
			const pid = Number(await Bun.file(pidFile).text());
			expect(() => process.kill(pid, 0)).toThrow();
		});

		it("cancels startup while keeping the event loop responsive", async () => {
			const { root, runtime, pidFile } = fixture();
			const controller = new AbortController();
			try {
				const operation = runtime.up({
					root,
					projectName: "demo",
					envVars: {},
					serviceNames: ["db"],
					model: { services: { db: { image: "postgres:16" } } },
					verbose: false,
					signal: controller.signal,
				});
				const outcome = operation.then(
					() => undefined,
					(error: unknown) => error,
				);
				// Wait for the disposable CLI to exist before testing cancellation.
				// A fixed timer can abort during adapter preparation under suite load.
				await until(() => Bun.file(pidFile).exists(), {
					what: "the CLI to start",
				});
				const pid = Number(await Bun.file(pidFile).text());
				const start = performance.now();
				controller.abort(new Error("cancel startup"));
				expect(await outcome).toMatchObject({ message: "cancel startup" });
				expect(performance.now() - start).toBeLessThan(1500);
				expect(() => process.kill(pid, 0)).toThrow();
			} finally {
				controller.abort();
			}
		});
	});
}
