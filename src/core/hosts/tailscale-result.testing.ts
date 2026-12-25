import type { TailscaleCommandResult } from "./tailscale-cli";

export const ok = (stdout = ""): TailscaleCommandResult => ({
	exitCode: 0,
	stdout,
	stderr: "",
});
export const fail = (stderr: string): TailscaleCommandResult => ({
	exitCode: 1,
	stdout: "",
	stderr,
});
