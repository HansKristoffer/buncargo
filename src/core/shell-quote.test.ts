import { describe, expect, it } from "bun:test";
import { splitCommandLine } from "./shell-quote";

describe("splitCommandLine", () => {
	it("splits on whitespace", () => {
		expect(splitCommandLine("  sleep   1 ")).toEqual(["sleep", "1"]);
		expect(splitCommandLine("")).toEqual([]);
	});

	it("groups quoted runs into one word", () => {
		expect(splitCommandLine(`sh -c "echo hi there"`)).toEqual([
			"sh",
			"-c",
			"echo hi there",
		]);
		expect(splitCommandLine(`--flag='a b'`)).toEqual(["--flag=a b"]);
	});

	it("keeps an empty quoted argument", () => {
		expect(splitCommandLine(`sh -c ""`)).toEqual(["sh", "-c", ""]);
	});

	it("treats single quotes as fully literal", () => {
		expect(splitCommandLine(`'a\\b'`)).toEqual(["a\\b"]);
	});

	it("honors backslash escapes outside quotes", () => {
		expect(splitCommandLine(`a\\ b`)).toEqual(["a b"]);
		expect(splitCommandLine(`a\\"b`)).toEqual([`a"b`]);
	});

	it("only lets a backslash escape the four shell metacharacters in double quotes", () => {
		expect(splitCommandLine(`"a\\nb"`)).toEqual([`a\\nb`]);
		expect(splitCommandLine(`"a\\"b"`)).toEqual([`a"b`]);
	});
});
