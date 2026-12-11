#!/usr/bin/env bun

import { existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { noteCheckoutCommand } from "../core/run-activity";
import {
	CONFIG_PATH_ENV,
	cliName,
	detachedRunMode,
} from "../core/runtime-flags";
import { findCheckoutRoot } from "../loader/find-config-file";
import { runCommand } from "./command-spec";
import {
	hasCommand,
	loadCommand,
	resolveCommandAlias,
} from "./commands/registry";
import { extractConfigFlag } from "./config-arg";
import { toCliError } from "./errors";
import * as log from "./log";
import { guardVersion } from "./version-guard";

const HELP_ALIASES = new Set(["--help", "-h"]);
const VERSION_ALIASES = new Set(["--version", "-v"]);

function failWith(error: unknown): never {
	const failure = toCliError(error);
	log.fail(failure.message, failure.hints);
}

/**
 * Run `buncargo <args>`. buncargo reads only its first argument as the
 * command: `--help x` is help and `--json runs` is an unknown command.
 */
async function dispatch(args: readonly string[]): Promise<number> {
	const [first = "help", ...rest] = args;

	let name = first;
	if (HELP_ALIASES.has(first)) name = "help";
	else if (VERSION_ALIASES.has(first)) name = "version";

	const command = loadCommand(name);
	if (command) return runCommand(await command, name === first ? rest : []);

	const alias = resolveCommandAlias(first);
	if (alias) {
		if (!rest.includes("--json")) {
			const bin = cliName();
			log.hint(
				`\`${bin} ${first}\` is \`${bin} ${alias}\`; use \`${bin} ${alias}\`.`,
			);
		}
		return dispatch([alias, ...rest]);
	}

	// A name that is no command may be an integration's namespace (`buncargo shopify env`).
	if (!first.startsWith("-")) {
		const { runIntegrationCommand } = await import("./integration-commands");
		const code = await runIntegrationCommand(first, rest);
		if (code !== undefined) return code;
	}

	const bin = cliName();
	const helpCommand = bin === "buncargo" ? "bunx buncargo help" : `${bin} help`;
	log.fail(`Unknown command: ${first}`, [
		`Run "${helpCommand}" for available commands.`,
	]);
}

async function main(): Promise<void> {
	// The file locks, process groups and port lookups are POSIX-only, so fail
	// here once instead of deep inside a command.
	if (process.platform === "win32") {
		log.fail("buncargo runs on macOS and Linux.", [
			"On Windows, run buncargo in WSL.",
		]);
	}

	// `<package>/src/cli` from source, `<package>/dist/cli` when installed.
	// Detached child processes were spawned by a parent that already ran the
	// version guard on the same checkout and binary.
	if (detachedRunMode() === undefined) {
		const cliDir = dirname(fileURLToPath(import.meta.url));
		await guardVersion(basename(dirname(cliDir)) === "src");
	}

	const extracted = extractConfigFlag(process.argv.slice(2), {
		isBuiltInCommand: hasCommand,
	});
	if (extracted.error) log.fail(extracted.error);
	if (extracted.configPath !== undefined && !extracted.asksForHelp) {
		const resolvedConfig = resolve(process.cwd(), extracted.configPath);
		if (!existsSync(resolvedConfig)) {
			log.fail(`Config file not found (--config): ${resolvedConfig}`);
		}
		// Forward to detached runs and in-checkout commands; `dev-links.ts`
		// strips `BUNCARGO_CONFIG` before spawning a linked repo.
		process.env[CONFIG_PATH_ENV] = resolvedConfig;
	}

	const args = extracted.args;
	const first = args[0];

	// A command in a checkout is the checkout in use: a detached run's idle
	// limit counts from it (`core/run-activity.ts`). One `utimes`, no fork.
	const usesCheckout =
		first !== undefined &&
		!first.startsWith("-") &&
		first !== "help" &&
		first !== "version" &&
		first !== "gc";
	let root: string | undefined;
	if (usesCheckout) {
		try {
			root = findCheckoutRoot(process.cwd());
		} catch {
			// A missing BUNCARGO_CONFIG is reported by the command itself; `--help` still prints.
		}
	}
	if (root !== undefined) noteCheckoutCommand(root);

	const code = await dispatch(args);

	// Exit now on failure: the code means something to the caller, and a
	// handle left open must not keep the process alive past it.
	if (code !== 0) process.exit(code);
}

main().catch(failWith);
