import { describe, it } from "bun:test";
import { resolveServices } from "../config/resolve";
import { runtimeContainer } from "../container-runtime/fake-runtime.testing";
import { until } from "../core/test-env.testing";
import { createServiceWatch } from "./service-watch";

describe("createServiceWatch", () => {
	it("watches the same services again once a suspended watch resumes", async () => {
		let running = true;
		let polls = 0;
		const said: string[] = [];
		const watch = createServiceWatch(
			{
				services: resolveServices({
					postgres: { port: 5432, healthCheck: false },
				}),
				projectName: "app",
				root: "/repo",
				runtime: {
					name: "docker",
					containers: async () => {
						polls++;
						return [
							runtimeContainer({
								state: running ? "running" : "exited",
								exitCode: 0,
								labels: { project: "app", service: "postgres" },
							}),
						];
					},
				},
			},
			"service-watch-session",
			5,
		);
		watch.report((message) => said.push(message));
		const stops = () => said.filter((line) => line.includes("stopped")).length;
		/** Up for a poll or two, then stopped: seen only by a live watch. */
		const stopAfterPolls = async () => {
			const from = polls;
			await until(() => polls > from + 1);
			running = false;
		};

		try {
			watch.watch(["postgres"]);
			await stopAfterPolls();
			await until(() => stops() === 1);

			watch.suspend();
			// Up again while nothing watches: a resumed watch starts from here.
			running = true;
			watch.resume();
			await stopAfterPolls();
			await until(() => stops() === 2);
		} finally {
			watch.stop();
		}
	});
});
