import { expect, test } from "bun:test";
import { type Command, parseArgs } from "../command-spec";
import { connectCommand } from "./connect";

// ConnectionStore.swift's commands, with the --json that ConnectionCommand.swift adds to each.
test.each([
	{ name: "status", args: ["--json"], ids: [] },
	{ name: "token", args: ["--json"], ids: [] },
	{ name: "token", args: ["--rotate", "--json"], ids: [] },
	{ name: "tcp", args: ["target-1", "--json"], ids: ["target-1"] },
	{ name: "disconnect", args: ["target-1", "--json"], ids: ["target-1"] },
	{ name: "revoke", args: ["run-1", "--json"], ids: ["run-1"] },
])("accepts BuncargoBar's connect $name $args", ({ name, args, ids }) => {
	const command = connectCommand.subcommands[name] as Command;

	expect(parseArgs(command.spec, args)).toMatchObject({
		values: { json: true },
		positionals: ids,
	});
});
