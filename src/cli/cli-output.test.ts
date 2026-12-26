import { beforeAll, describe, expect, it } from "bun:test";
import { useTempDirs } from "../core/test-env.testing";
import { buncargoVersion } from "../core/version";
import { runCli } from "./cli.testing";

/**
 * Pins what each command prints for `--help`, and how the root handles help,
 * version and unknown input. Scripts and CI call these, so a changed or
 * removed line is a breaking change; an added command or flag only adds lines.
 *
 * Runs the real `bin.ts` in an empty directory, so no `dev.config.ts` adds
 * tasks or integration commands to the root help.
 */

const tempDir = useTempDirs("all");
let cwd = "";
beforeAll(() => {
	cwd = tempDir("buncargo-cli-output-");
});
const version = buncargoVersion();
if (!version) throw new Error("buncargo version not found");

function run(args: string[]): string {
	const result = runCli(cwd, args, {
		env: { NO_COLOR: "1", FORCE_COLOR: "0" },
	});

	const clean = (text: string) =>
		text.replaceAll(`v${version}`, "v<version>").replaceAll(cwd, "<cwd>");

	return [
		`exit ${result.exitCode}`,
		`--- stdout\n${clean(result.stdout)}`,
		`--- stderr\n${clean(result.stderr)}`,
	].join("\n");
}

/** Every command that answers `--help` with its own options. */
const HELP_COMMANDS = [
	["setup"],
	["run"],
	["wait"],
	["generate"],
	["build"],
	["exec"],
	["slot"],
	["connect"],
	["dev"],
	["start"],
	["typecheck"],
	["check"],
	["predeploy"],
	["files"],
	["links"],
	["links", "pin"],
	["links", "unpin"],
	["secrets"],
	["ci"],
	["env", "set"],
	["env", "unset"],
	["url"],
	["open"],
	["stop"],
	["restart"],
	["send"],
	["logs"],
	["ports"],
	["sql"],
	["prune"],
	["gc"],
	["ls"],
	["status"],
	["runs"],
	["doctor"],
	["prisma"],
];

describe("buncargo CLI output", () => {
	for (const command of HELP_COMMANDS) {
		it(`${command.join(" ")} --help`, () => {
			expect(run([...command, "--help"])).toMatchSnapshot();
		});
	}

	// The root: help, version, and what is not a command.
	for (const args of [
		[],
		["help", "agents"],
		// Built from every command's exit codes.
		["help", "agents", "exits"],
		["version"],
		["nope"],
		["--json", "runs"],
		// Subcommand namespaces answer unknown input, `--help` included.
		["hosts", "--help"],
		["bar", "--help"],
		["typecheck", "--nope"],
		// 2 is "no such target"; the menu bar app tells it from 3.
		["stop", "nope"],
		// A bare stop is the whole run: here there is none.
		["stop"],
		// A handler that returns its exit code.
		["wait"],
		["dev", "--profile"],
		["runs", "--json"],
	]) {
		it(`buncargo ${args.join(" ")}`.trimEnd(), () => {
			expect(run(args)).toMatchSnapshot();
		});
	}

	it("answers every spelling of help and version alike", () => {
		const help = run([]);
		// Only the first argument names the command; later ones are not read.
		for (const args of [["--help"], ["-h"], ["help"], ["--help", "dev"]])
			expect(run(args)).toBe(help);

		const versionOutput = run(["version"]);
		for (const args of [["--version"], ["-v"], ["-v", "dev"]])
			expect(run(args)).toBe(versionOutput);
	});

	// `down` is not a command, but agents type it.
	it("runs down as stop, with a hint", () => {
		const down = runCli(cwd, ["down", "--help"]);
		expect(down.stdout).toBe(runCli(cwd, ["stop", "--help"]).stdout);
		expect(down.stderr).toContain("`buncargo down` is `buncargo stop`");
	});
});
