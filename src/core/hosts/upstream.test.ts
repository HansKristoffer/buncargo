import { describe, expect, it } from "bun:test";
import { createUpstreamResolver } from "./upstream";

describe("createUpstreamResolver", () => {
	it("resolves to undefined when neither family accepts", async () => {
		const resolver = createUpstreamResolver(async () => false);
		expect(await resolver.resolve(4901)).toBeUndefined();
	});

	it("probes once per port and reuses the answer", async () => {
		const probed: string[] = [];
		const resolver = createUpstreamResolver(async (_port, host) => {
			probed.push(host);
			return host === "::1";
		});

		await resolver.resolve(4901);
		await resolver.resolve(4901);

		expect(probed).toEqual(["127.0.0.1", "::1"]);
	});

	it("re-probes after forget, so a restart can switch family", async () => {
		let family = "127.0.0.1";
		const resolver = createUpstreamResolver(
			async (_port, host) => host === family,
		);

		expect((await resolver.resolve(4901))?.authority).toBe("127.0.0.1");

		family = "::1";
		expect((await resolver.resolve(4901))?.authority).toBe("127.0.0.1");

		resolver.forget(4901);
		expect((await resolver.resolve(4901))?.authority).toBe("[::1]");
	});

	it("keeps ports independent", async () => {
		const resolver = createUpstreamResolver(async (port, host) =>
			port === 4900 ? host === "127.0.0.1" : host === "::1",
		);

		expect((await resolver.resolve(4900))?.authority).toBe("127.0.0.1");
		expect((await resolver.resolve(4901))?.authority).toBe("[::1]");
	});
});
