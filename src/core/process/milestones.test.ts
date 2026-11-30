import { expect, it } from "bun:test";
import { createMilestoneScanner } from "./milestones";

it("reports a milestone once its line is complete, across chunks and escapes", () => {
	const scanner = createMilestoneScanner([
		{ pattern: /compiled in (\S+)/, text: (match) => `compiled (${match[1]})` },
	]);
	expect(scanner.push("\u001b[32mcompiled in")).toEqual([]);
	expect(scanner.push(" 1.2s\u001b[0m\r\nready\n")).toEqual([
		"compiled (1.2s)",
	]);
});

it("reports a step printed twice twice, and every milestone a line matches", () => {
	const scanner = createMilestoneScanner([
		{ pattern: /reloaded/g, text: "reloaded" },
		{ pattern: /functions/, text: "functions" },
	]);
	// A global pattern keeps no `lastIndex` from one line to the next.
	expect(scanner.push("reloaded functions\nreloaded\n")).toEqual([
		"reloaded",
		"functions",
		"reloaded",
	]);
});

it("drops a milestone whose text comes out empty", () => {
	const scanner = createMilestoneScanner([
		{ pattern: /step(\d*)/, text: (match) => match[1] ?? "" },
	]);
	expect(scanner.push("step\nstep2\n")).toEqual(["2"]);
});
