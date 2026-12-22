import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { resolveServices } from "../config/resolve";
import { fakeRuntime, runtimeContainer } from "./fake-runtime.testing";
import { assertServicePortsClaimable } from "./service-ports";

/** Claim a port this process listens on, when Docker lists `others` holding it. */
describe("a service port the project's own containers do not hold", () => {
	let held: Bun.TCPSocketListener;
	beforeEach(() => {
		const socket = { data() {} };
		held = Bun.listen({ hostname: "0.0.0.0", port: 0, socket });
	});
	afterEach(() => held.stop(true));

	async function claim(root: string, others: readonly string[]) {
		const { port } = held;
		const asked: (string | undefined)[] = [];
		const runtime = fakeRuntime({
			containers: async (_signal, project) => {
				asked.push(project);
				if (project !== undefined) return [];
				return others.map((composeProject) =>
					runtimeContainer({
						name: `${composeProject}-db-1`,
						ports: [port],
						labels: { composeProject },
					}),
				);
			},
		});
		const refusal = await assertServicePortsClaimable(
			runtime,
			resolveServices({ db: { port } }),
			{ db: port },
			{ root, projectName: "mine", containerOwners: new Map() },
		).catch((error: Error) => error.message.replaceAll(`${port}`, "<port>"));
		return { asked, refusal };
	}
	const REFUSAL = "port <port> held by container other-db-1 (project other)";

	// Docker's port proxy runs as root: `/proc` names nobody for its socket.
	it("is refused for another project's container, its holder unseen", async () => {
		const getuid = spyOn(process, "getuid").mockReturnValue(1);
		try {
			const { asked, refusal } = await claim("/repo", ["other"]);
			expect(refusal).toStartWith(REFUSAL);
			expect(asked).toEqual([undefined]);
		} finally {
			getuid.mockRestore();
		}
	});

	// Colima forwards ports from a process started in the checkout.
	it("is refused for another project's container behind a process of this checkout", async () => {
		const { refusal } = await claim(process.cwd(), ["other"]);
		expect(refusal).toStartWith(REFUSAL);
	});

	// A listener on another address, or this project's container on the host's
	// own network: `up` works, and says so better when it does not. Linux only:
	// `lsof` names the holder on macOS, whoever this process says it is.
	it.skipIf(process.platform !== "linux")(
		"is left to `up` when nothing says who holds it",
		async () => {
			const getuid = spyOn(process, "getuid").mockReturnValue(1);
			try {
				expect((await claim("/repo", [])).refusal).toBeUndefined();
				expect((await claim("/repo", ["mine"])).refusal).toBeUndefined();
			} finally {
				getuid.mockRestore();
			}
		},
	);

	it("asks for no listing once it is free", async () => {
		held.stop(true);
		expect(await claim("/repo", ["other"])).toEqual({
			asked: [],
			refusal: undefined,
		});
	});
});
