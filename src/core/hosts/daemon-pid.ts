import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { chownToInvokingUser, getStateDir } from "../state-paths";
import { getPidfilePath } from "./paths";

/** Which process is running the `:443` proxy, for the daemon and the CLI. */

export function readDaemonPid(): number | undefined {
	const path = getPidfilePath();
	if (!existsSync(path)) return undefined;
	const pid = Number.parseInt(readFileSync(path, "utf-8").trim(), 10);
	return Number.isFinite(pid) ? pid : undefined;
}

export function writeDaemonPid(pid: number): void {
	mkdirSync(getStateDir(), { recursive: true });
	const path = getPidfilePath();
	writeFileSync(path, `${pid}\n`);
	chownToInvokingUser(path);
}

/** Forget this daemon as it exits; one that started since owns the file. */
export function releaseDaemonPid(pid: number): void {
	if (readDaemonPid() !== pid) return;
	rmSync(getPidfilePath(), { force: true });
}
