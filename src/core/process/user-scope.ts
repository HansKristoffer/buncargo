import { existsSync } from "node:fs";
import { join } from "node:path";
import { systemdScopeEnabled } from "../runtime-flags";
import { lookupOnPath } from "../tool-binary";

/**
 * `argv` wrapped to run in a systemd user scope of its own, when the machine
 * has a user manager; `argv` unchanged otherwise.
 *
 * On Linux a `detached` process stays in its parent's cgroup, so restarting the
 * `systemctl --user` service a harness runs as kills it; a scope outlives that.
 * `systemd-run --scope` execs in place: the pid and environment stay.
 */
export function inOwnUserScope(
	argv: readonly string[],
	description: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string[] {
	if (platform !== "linux" || !systemdScopeEnabled(env)) return [...argv];

	// The user manager's private socket is what says one is running.
	const runtimeDir = env.XDG_RUNTIME_DIR;
	const hasUserManager =
		runtimeDir && existsSync(join(runtimeDir, "systemd", "private"));
	if (!hasUserManager) return [...argv];

	const systemdRun = lookupOnPath("systemd-run", env);
	if (!systemdRun) return [...argv];

	return [
		systemdRun,
		"--user",
		"--scope",
		"--collect",
		"--quiet",
		`--description=${description}`,
		"--",
		...argv,
	];
}
