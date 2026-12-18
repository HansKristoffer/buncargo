import { describe, expect, it, spyOn } from "bun:test";
import * as log from "./log";

describe("withJsonOutput", () => {
	it("isolates stdout/stderr routing between concurrent async commands", async () => {
		const stdoutLines: string[] = [];
		const stderrLines: string[] = [];
		const logSpy = spyOn(console, "log").mockImplementation((msg: string) => {
			stdoutLines.push(msg);
		});
		const errSpy = spyOn(console, "error").mockImplementation((msg: string) => {
			stderrLines.push(msg);
		});

		try {
			const jsonEntered = Promise.withResolvers<void>();
			const plainLogged = Promise.withResolvers<void>();

			const jsonRun = log.withJsonOutput(true, async () => {
				log.info("from-json-before");
				jsonEntered.resolve();
				await plainLogged.promise;
				log.done("from-json-after");
			});

			const plainRun = log.withJsonOutput(false, async () => {
				await jsonEntered.promise;
				log.info("from-plain");
				plainLogged.resolve();
			});

			await Promise.all([jsonRun, plainRun]);

			expect(stdoutLines.some((line) => line.includes("from-plain"))).toBe(
				true,
			);
			expect(stdoutLines.some((line) => line.includes("from-json"))).toBe(
				false,
			);
			expect(
				stderrLines.some((line) => line.includes("from-json-before")),
			).toBe(true);
			expect(stderrLines.some((line) => line.includes("from-json-after"))).toBe(
				true,
			);
			expect(stderrLines.some((line) => line.includes("from-plain"))).toBe(
				false,
			);
		} finally {
			logSpy.mockRestore();
			errSpy.mockRestore();
		}
	});
});
