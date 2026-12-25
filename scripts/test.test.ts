import { expect, it } from "bun:test";
import { testWorkers } from "./test";

it("runs one worker per CPU up to the cap", () => {
	expect(testWorkers(undefined, 64)).toBe(8);
	// A hosted CI runner keeps its own core count.
	expect(testWorkers(undefined, 4)).toBe(4);
	expect(testWorkers("", 3)).toBe(3);
});

it("lets TEST_WORKERS go below or past the cap", () => {
	expect(testWorkers("2", 64)).toBe(2);
	expect(testWorkers("32", 64)).toBe(32);
});

it.each(["0", "-1", "all", "2.5"])("refuses TEST_WORKERS=%s", (value) => {
	expect(() => testWorkers(value, 64)).toThrow("TEST_WORKERS");
});
