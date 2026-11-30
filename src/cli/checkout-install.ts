import { writeSync } from "node:fs";
import { relative } from "node:path";
import { connectProcessEnv } from "../core/child-env";
import { withFileLockSync } from "../core/file-lock";
import {
	detectPackageManager,
	type PackageManagerSpec,
	unsetConfigVariables,
} from "../core/package-manager";
import { INSTALLING_ENV, SKIP_INSTALL_ENV } from "../core/runtime-flags";
import { shellQuote } from "../core/shell-quote";
import { projectStateFilePath } from "../core/state-paths";
import { CliError } from "./errors";
import { lockfileStamp, writeInstallStamp } from "./install-stamp";
import { type InstallNeed, installNeed } from "./version-guard";

/** A cold install of a large monorepo, postinstall scripts included. */
const INSTALL_LOCK_TIMEOUT_MS = 10 * 60_000;

/**
 * Frozen-lockfile install in the checkout (`bun install --frozen-lockfile`,
 * `pnpm install --frozen-lockfile`, …), before the command it was asked for.
 * The project's postinstall scripts (`prisma generate`) run as part of it.
 *
 * `stillNeeded` is asked again under the checkout's lock: by default, whether
 * the dependencies still predate the lockfile.
 *
 * Its output goes to stderr, so a `--json` command's stdout stays one JSON
 * document. Agents in several terminals of one worktree install once: the
 * others wait on the checkout's lock and find it done.
 *
 * It refuses to start an install that cannot succeed: one whose `.npmrc`
 * needs a registry token the environment lacks. A failed install leaves
 * `node_modules` partly unlinked, so the next command finds less than the
 * stale install it had.
 */
export function installCheckout(
	need: InstallNeed,
	stillNeeded: () => boolean = () => installNeed(need.dir) !== undefined,
): void {
	withFileLockSync(
		projectStateFilePath(need.dir, "install"),
		() => {
			// Another buncargo may have installed while this one waited.
			if (!stillNeeded()) return;

			const manager = detectPackageManager(need.dir);
			const stamp = lockfileStamp(need.dir);
			const where = relative(process.cwd(), need.dir) || ".";
			refuseUnsetConfigVariables(need, manager);
			writeSync(
				2,
				`buncargo: ${need.reason} in ${where}; running ${manager.frozenInstallDisplay}\n`,
			);

			const args = manager.frozenInstallArgs();
			let result: ReturnType<typeof Bun.spawnSync>;
			try {
				result = Bun.spawnSync(args, {
					cwd: need.dir,
					stdin: "ignore",
					stdout: 2,
					stderr: "inherit",
					env: { ...connectProcessEnv(), [INSTALLING_ENV]: "1" },
				});
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				throw new CliError(
					`Could not run \`${manager.frozenInstallDisplay}\` in ${need.dir}: ${detail}`,
					[
						`Install ${manager.name} on PATH, then run \`${manager.installCommand}\` in ${need.dir}.`,
					],
				);
			}

			if (result.exitCode !== 0) {
				const failure = `${manager.frozenInstallDisplay} failed in ${need.dir} (exit ${result.exitCode}); its output is above. node_modules may now be partly unlinked (an install removes packages before it relinks them), so commands there can fail until an install succeeds.`;
				throw new CliError(failure, [
					`Fix what it reports and run \`${manager.installCommand}\` in ${need.dir} until it succeeds, then run the command again.`,
				]);
			}

			// A frozen install leaves the lockfile as it was.
			if (stamp !== undefined) writeInstallStamp(need.dir, stamp);
		},
		{ timeoutMs: INSTALL_LOCK_TIMEOUT_MS },
	);
}

/** Stop before an install whose config needs variables that are not set. */
function refuseUnsetConfigVariables(
	need: InstallNeed,
	manager: PackageManagerSpec,
): void {
	const unset = unsetConfigVariables(need.dir, manager);
	if (unset.length === 0) return;

	const names = [...new Set(unset.flatMap((entry) => entry.names))];
	const refs = unset
		.map(
			(entry) =>
				`${entry.names.map((name) => `\${${name}}`).join(", ")} in ${entry.file}`,
		)
		.join("; ");
	const message = `${need.reason} in ${need.dir}, but \`${manager.frozenInstallDisplay}\` would fail: ${refs} ${names.length === 1 ? "is" : "are"} not set. Not installing, so node_modules stays as it is.`;
	const hints = [`Export ${names.join(", ")}, then run the command again.`];
	if (!need.missing) {
		const command = ["bunx", "buncargo", ...process.argv.slice(2)]
			.map(shellQuote)
			.join(" ");
		hints.push(
			`Or start on the current node_modules without installing: \`${SKIP_INSTALL_ENV}=1 ${command}\` (dependencies may be stale).`,
		);
	}
	hints.push(
		`If no dependency comes from that registry, run \`${manager.installCommand}\` in ${need.dir} yourself (it only warns about the variable).`,
	);
	throw new CliError(message, hints);
}
