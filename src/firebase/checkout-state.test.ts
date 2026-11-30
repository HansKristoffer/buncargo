import { describe, expect, it } from "bun:test";
import { FirebaseCheckouts } from "./checkout-state";

describe("FirebaseCheckouts", () => {
	it("hands a checkout only its own config, never the last-configured one's", () => {
		const checkouts = new FirebaseCheckouts();
		const config = { tmpDir: "/tmp/bcfb-aaaaaaaa" } as never;
		checkouts.of("/work/a").config = config;
		checkouts.lastRoot = "/work/a";

		expect(checkouts.configOf("/work/a")).toBe(config);
		expect(checkouts.configOf("/work/b")).toBeUndefined();
	});
});
