import { expect, it } from "bun:test";
import { createMilestoneScanner } from "./milestones";

/** The texts a scanner reports for `output`. */
function texts(
	scanner: ReturnType<typeof createMilestoneScanner>,
	output: string,
) {
	return scanner.push(output).map((milestone) => milestone.text);
}

it("reports a milestone once its line is complete, across chunks and escapes", () => {
	const scanner = createMilestoneScanner([
		{ pattern: /compiled in (\S+)/, text: (match) => `compiled (${match[1]})` },
	]);
	expect(texts(scanner, "\u001b[32mcompiled in")).toEqual([]);
	expect(texts(scanner, " 1.2s\u001b[0m\r\nready\n")).toEqual([
		"compiled (1.2s)",
	]);
});

it("strips a colour code a chunk boundary cut in two", () => {
	const scanner = createMilestoneScanner([
		{ pattern: /^ready/, text: "ready" },
	]);
	expect(texts(scanner, "\u001b[3")).toEqual([]);
	expect(texts(scanner, "2mready\u001b[0m\n")).toEqual(["ready"]);
});

it("reports a line ending in a bare carriage return at once: the app may print nothing after it", () => {
	const scanner = createMilestoneScanner([
		{ pattern: /^Shutting down/, text: "stopping" },
	]);
	expect(texts(scanner, "Shutting down\r")).toEqual(["stopping"]);
	expect(texts(scanner, "\n")).toEqual([]);
});

it("reports a step printed twice twice, and every milestone a line matches", () => {
	const scanner = createMilestoneScanner([
		{ pattern: /reloaded/g, text: "reloaded" },
		{ pattern: /functions/, text: "functions" },
	]);
	// A global pattern keeps no `lastIndex` from one line to the next.
	expect(texts(scanner, "reloaded functions\nreloaded\n")).toEqual([
		"reloaded",
		"functions",
		"reloaded",
	]);
});

it("drops a milestone whose text comes out empty", () => {
	const scanner = createMilestoneScanner([
		{ pattern: /step(\d*)/, text: (match) => match[1] ?? "" },
	]);
	expect(texts(scanner, "step\nstep2\n")).toEqual(["2"]);
});

it("marks a milestone that went wrong as failed, and only that one", () => {
	const scanner = createMilestoneScanner([
		{ pattern: /loaded/, text: "loaded" },
		{ pattern: /failed to load/, text: "failed to load", failed: true },
	]);
	expect(scanner.push("failed to load\nloaded\n")).toEqual([
		{ text: "failed to load", failed: true },
		{ text: "loaded" },
	]);
});
