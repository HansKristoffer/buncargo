import { describe, expect, it } from "bun:test";
import { extractConfigFlag } from "./config-arg";

const extract = (
	args: readonly string[],
	isBuiltIn = (_name: string) => true,
) => extractConfigFlag(args, { isBuiltInCommand: isBuiltIn });

describe("extractConfigFlag", () => {
	it("extracts --config before or after built-in command names", () => {
		expect(extract(["--config", "/a/b.ts", "dev", "--detach"])).toEqual({
			configPath: "/a/b.ts",
			args: ["dev", "--detach"],
			asksForHelp: false,
		});
		expect(extract(["--config=/a/b.ts", "env", "--json"])).toEqual({
			configPath: "/a/b.ts",
			args: ["env", "--json"],
			asksForHelp: false,
		});
		expect(extract(["dev", "--config", "/a/b.ts", "web"])).toEqual({
			configPath: "/a/b.ts",
			args: ["dev", "web"],
			asksForHelp: false,
		});
		expect(extract(["status", "--config=/a/b.ts", "--json"])).toEqual({
			configPath: "/a/b.ts",
			args: ["status", "--json"],
			asksForHelp: false,
		});
	});

	it("leaves trailing --config untouched on forwarding and integration commands while honoring leading --config", () => {
		expect(extract(["exec", "--", "tool", "--config", "tool.json"])).toEqual({
			configPath: undefined,
			args: ["exec", "--", "tool", "--config", "tool.json"],
			asksForHelp: false,
		});
		expect(extract(["exec", "tool", "--config", "tool.json"])).toEqual({
			configPath: undefined,
			args: ["exec", "tool", "--config", "tool.json"],
			asksForHelp: false,
		});
		expect(
			extract([
				"--config",
				"/ext.ts",
				"exec",
				"--",
				"tool",
				"--config",
				"tool.json",
			]),
		).toEqual({
			configPath: "/ext.ts",
			args: ["exec", "--", "tool", "--config", "tool.json"],
			asksForHelp: false,
		});
		expect(
			extract(["prisma", "--config", "prisma.config.ts", "migrate"]),
		).toEqual({
			configPath: undefined,
			args: ["prisma", "--config", "prisma.config.ts", "migrate"],
			asksForHelp: false,
		});
		expect(
			extract([
				"--config",
				"/ext.ts",
				"prisma",
				"--config",
				"prisma.config.ts",
			]),
		).toEqual({
			configPath: "/ext.ts",
			args: ["prisma", "--config", "prisma.config.ts"],
			asksForHelp: false,
		});
		expect(
			extract(
				["shopify", "dev", "--config", "staging"],
				(name) => name === "dev",
			),
		).toEqual({
			configPath: undefined,
			args: ["shopify", "dev", "--config", "staging"],
			asksForHelp: false,
		});
		expect(
			extract(
				["--config", "/ext.ts", "shopify", "dev", "--config", "staging"],
				(name) => name === "dev",
			),
		).toEqual({
			configPath: "/ext.ts",
			args: ["shopify", "dev", "--config", "staging"],
			asksForHelp: false,
		});
	});

	it("rejects missing or duplicate --config values unless --help is requested", () => {
		expect(extract(["dev", "--config"]).error).toContain(
			"--config requires a value",
		);
		expect(extract(["dev", "--config="]).error).toContain(
			"--config requires a value",
		);
		expect(extract(["dev", "--config", "--detach"]).error).toContain(
			"--config requires a value",
		);
		expect(
			extract(["--config", "/a.ts", "dev", "--config", "/b.ts"]).error,
		).toContain("--config is given twice");
		expect(extract(["dev", "--config", "--help"])).toEqual({
			configPath: undefined,
			args: ["dev", "--help"],
			asksForHelp: true,
		});
		expect(extract(["--config", "/missing.ts", "dev", "--help"])).toEqual({
			configPath: undefined,
			args: ["dev", "--help"],
			asksForHelp: true,
		});
		expect(extract(["--config", "--help"])).toEqual({
			configPath: undefined,
			args: ["--help"],
			asksForHelp: true,
		});
	});
});
