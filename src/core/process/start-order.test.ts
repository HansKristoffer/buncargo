import { describe, expect, it } from "bun:test";
import type { AppConfig } from "../../types";
import { planSpawnOrder } from "./start-order";

const worker = (extra: Partial<AppConfig> = {}): AppConfig =>
	({ kind: "worker", devCommand: "x", ...extra }) as AppConfig;

describe("planSpawnOrder", () => {
	it("is one layer without startAfter, as the old wave was", () => {
		const order = planSpawnOrder({ a: worker(), b: worker() }, true);
		expect(order.beforeTunnels).toEqual([["a", "b"]]);
		expect(order.afterTunnels).toEqual([]);
	});

	it("layers apps by startAfter", () => {
		const order = planSpawnOrder(
			{
				shopify: worker({ startAfter: ["platform", "api"] }),
				platform: worker({ startAfter: ["api"] }),
				api: worker(),
				ext: worker(),
			},
			false,
		);
		expect(order.beforeTunnels).toEqual([
			["api", "ext"],
			["platform"],
			["shopify"],
		]);
	});

	// A dependency outside the start set is already up (reused, or not selected).
	it("treats a dependency outside the set as satisfied", () => {
		const order = planSpawnOrder(
			{ web: worker({ startAfter: ["api"] }) },
			false,
		);
		expect(order.beforeTunnels).toEqual([["web"]]);
	});

	it("puts apps that start after a public-URL app behind the tunnels", () => {
		const order = planSpawnOrder(
			{
				api: worker(),
				hooks: worker({ needsPublicUrls: true }),
				after: worker({ startAfter: ["hooks"] }),
			},
			true,
		);
		expect(order.beforeTunnels).toEqual([["api"]]);
		expect(order.afterTunnels).toEqual([["hooks"], ["after"]]);
	});

	it("ignores needsPublicUrls when nothing is deferred", () => {
		const order = planSpawnOrder(
			{ hooks: worker({ needsPublicUrls: true }) },
			false,
		);
		expect(order.beforeTunnels).toEqual([["hooks"]]);
	});

	it("fails loudly on a cycle validation should have caught", () => {
		expect(() =>
			planSpawnOrder(
				{ a: worker({ startAfter: ["b"] }), b: worker({ startAfter: ["a"] }) },
				false,
			),
		).toThrow("Circular startAfter");
	});

	it("separates barrierApps and their transitive startAfter deps into beforeBarrier", () => {
		const order = planSpawnOrder(
			{
				proxy: worker(),
				firebase: worker({ startAfter: ["proxy"] }),
				api: worker(),
				web: worker({ startAfter: ["api"], needsPublicUrls: true }),
			},
			true,
			["firebase"],
		);
		expect(order.beforeBarrier).toEqual([["proxy"], ["firebase"]]);
		expect(order.beforeTunnels).toEqual([["api"]]);
		expect(order.afterTunnels).toEqual([["web"]]);
	});

	it("leaves beforeBarrier empty when barrierApps are outside the start set (reused)", () => {
		const order = planSpawnOrder(
			{ api: worker(), web: worker({ startAfter: ["firebase"] }) },
			false,
			["firebase"],
		);
		expect(order.beforeBarrier).toEqual([]);
		expect(order.beforeTunnels).toEqual([["api", "web"]]);
	});

	it("fails loudly when a barrier app waits for public URLs under defer", () => {
		expect(() =>
			planSpawnOrder(
				{
					tunnelled: worker({ needsPublicUrls: true }),
					firebase: worker({ startAfter: ["tunnelled"] }),
					web: worker(),
				},
				true,
				["firebase"],
			),
		).toThrow("needsPublicUrls");
	});
});
