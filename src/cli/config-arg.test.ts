import { describe, expect, it } from "bun:test";
import { extractConfigFlag } from "./config-arg";

describe("extractConfigFlag", () => {
	it("extracts --config before or after built-in command names", () => {
		expect(
			extractConfigFlag(["--config", "/a/b.ts", "dev", "--detach"]),
		).toEqual({
			configPath: "/a/b.ts",
			args: ["dev", "--detach"],
			asksForHelp: false,
		});
		expect(extractConfigFlag(["--config=/a/b.ts", "env", "--json"])).toEqual({
			configPath: "/a/b.ts",
			args: ["env", "--json"],
			asksForHelp: false,
		});
		expect(extractConfigFlag(["dev", "--config", "/a/b.ts", "web"])).toEqual({
			configPath: "/a/b.ts",
			args: ["dev", "web"],
			asksForHelp: false,
		});
		expect(extractConfigFlag(["status", "--config=/a/b.ts", "--json"])).toEqual(
			{
				configPath: "/a/b.ts",
				args: ["status", "--json"],
				asksForHelp: false,
			},
		);
	});

	it("leaves trailing --config untouched on forwarding and integration commands while honoring leading --config", () => {
		expect(
			extractConfigFlag(["exec", "--", "tool", "--config", "tool.json"]),
		).toEqual({
			configPath: undefined,
			args: ["exec", "--", "tool", "--config", "tool.json"],
			asksForHelp: false,
		});
		expect(
			extractConfigFlag(["exec", "tool", "--config", "tool.json"]),
		).toEqual({
			configPath: undefined,
			args: ["exec", "tool", "--config", "tool.json"],
			asksForHelp: false,
		});
		expect(
			extractConfigFlag([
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
			extractConfigFlag(["prisma", "--config", "prisma.config.ts", "migrate"]),
		).toEqual({
			configPath: undefined,
			args: ["prisma", "--config", "prisma.config.ts", "migrate"],
			asksForHelp: false,
		});
		expect(
			extractConfigFlag([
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
			extractConfigFlag(["shopify", "dev", "--config", "staging"], {
				isBuiltInCommand: (name) => name === "dev",
			}),
		).toEqual({
			configPath: undefined,
			args: ["shopify", "dev", "--config", "staging"],
			asksForHelp: false,
		});
		expect(
			extractConfigFlag(
				["--config", "/ext.ts", "shopify", "dev", "--config", "staging"],
				{ isBuiltInCommand: (name) => name === "dev" },
			),
		).toEqual({
			configPath: "/ext.ts",
			args: ["shopify", "dev", "--config", "staging"],
			asksForHelp: false,
		});
	});

	it("rejects missing or duplicate --config values unless --help is requested", () => {
		expect(extractConfigFlag(["dev", "--config"]).error).toContain(
			"--config requires a value",
		);
		expect(extractConfigFlag(["dev", "--config="]).error).toContain(
			"--config requires a value",
		);
		expect(extractConfigFlag(["dev", "--config", "--detach"]).error).toContain(
			"--config requires a value",
		);
		expect(
			extractConfigFlag(["--config", "/a.ts", "dev", "--config", "/b.ts"])
				.error,
		).toContain("--config is given twice");
		expect(extractConfigFlag(["dev", "--config", "--help"])).toEqual({
			configPath: undefined,
			args: ["dev", "--help"],
			asksForHelp: true,
		});
		expect(
			extractConfigFlag(["--config", "/missing.ts", "dev", "--help"]),
		).toEqual({
			configPath: undefined,
			args: ["dev", "--help"],
			asksForHelp: true,
		});
		expect(extractConfigFlag(["--config", "--help"])).toEqual({
			configPath: undefined,
			args: ["--help"],
			asksForHelp: true,
		});
	});
});
