import { expect, it } from "bun:test";
import {
	NOT_CI,
	useEnv,
	useTempDirs,
	useTempHome,
	withEnv,
} from "../core/test-env.testing";
import { dockerListLine, useFakeDocker } from "../docker/fake-docker.testing";
import { createDevEnvironment } from "./create-dev-environment";

useTempHome();
useEnv({ ...NOT_CI, BUNCARGO_PORT_OFFSET: undefined });
const tempDir = useTempDirs();
const fakeDocker = useFakeDocker();

// Every start in a checkout whose containers still run finds its ports taken.
// Listing the whole machine to learn that they are its own is the slow way.
it("keeps the block its own containers hold, asking Docker about them alone", async () => {
	const root = tempDir("buncargo-warm-ports-");
	const docker = fakeDocker({ ps: { stdout: "" } });
	const allocate = async () => {
		const env = createDevEnvironment(
			{
				projectPrefix: "warm",
				services: { postgres: { port: 5432 } },
				docker: { runtime: "docker" },
				options: { verbose: false },
			},
			{ root },
		);
		docker.resetCalls();
		await withEnv({ PATH: `${docker.root}:${process.env.PATH}` }, () =>
			env.prepareStartAsync(),
		);
		const isNarrow = docker.calls().map((args) => args.includes("--filter"));
		return { port: env.ports.postgres, project: env.projectName, isNarrow };
	};

	const { port, project, isNarrow } = await allocate();
	expect(isNarrow).toEqual([]);

	const held = Bun.listen({ hostname: "0.0.0.0", port, socket: { data() {} } });
	const heldBy = (owner: string) =>
		docker.setReplies({
			ps: {
				stdout: `${dockerListLine({
					id: "a1",
					ports: `0.0.0.0:${port}->5432/tcp`,
					project: owner,
				})}\n`,
			},
		});
	try {
		heldBy(project);
		expect(await allocate()).toEqual({ port, project, isNarrow: [true] });

		// Not its own: only all of them say whose it is, and the block moves.
		heldBy("another-project");
		const moved = await allocate();
		expect(moved.port).not.toBe(port);
		expect(moved.isNarrow).toEqual([true, false]);
	} finally {
		held.stop(true);
	}
});
