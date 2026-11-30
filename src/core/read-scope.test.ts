import { describe, expect, it } from "bun:test";
import { sharedRead, shareReads } from "./read-scope";

describe("sharedRead", () => {
	it("reads once per key inside a scope, and every time outside one", async () => {
		let reads = 0;
		const read = () => sharedRead("key", () => ++reads);

		expect([read(), read()]).toEqual([1, 2]);
		await shareReads(async () => {
			await Promise.resolve();
			expect([read(), read(), sharedRead("other", () => -1)]).toEqual([
				3, 3, -1,
			]);
		});
		// A new scope reads the machine again.
		await shareReads(async () => {
			expect(read()).toBe(4);
		});
	});

	it("shares one pending read between concurrent callers", async () => {
		let reads = 0;
		const read = () =>
			sharedRead("pending", async () => {
				reads++;
				return "answer";
			});
		const answers = await shareReads(() => Promise.all([read(), read()]));
		expect(answers).toEqual(["answer", "answer"]);
		expect(reads).toBe(1);
	});
});
