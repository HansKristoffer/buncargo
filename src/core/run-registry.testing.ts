import { readProcessIdentity } from "./process-identity";
import {
	CHECKOUT_HOLD,
	LIVE,
	type RunAppEntry,
	type RunEntry,
} from "./run-registry";

/**
 * A pid above every platform's limit (Linux caps at 2^22, macOS lower), so no
 * process ever has it: a run entry with it reads as owned by a dead process.
 */
export const DEAD_PID = 2 ** 22 + 1;

/**
 * A live run of `demo` at `/repo` with no apps or services, owned by a dead
 * pid and started now. Tests override the fields they observe.
 */
export function runEntry(extra: Partial<RunEntry> = {}): RunEntry {
	const now = new Date().toISOString();
	return {
		sessionId: "s1",
		projectPrefix: "demo",
		projectName: "demo",
		root: "/repo",
		worktree: null,
		pid: DEAD_PID,
		startedAt: now,
		updatedAt: now,
		lifecycle: LIVE,
		hold: CHECKOUT_HOLD,
		hosts: null,
		cli: { program: "bun" },
		apps: [],
		services: [],
		...extra,
	};
}

/** A live run owned, identity and all, by the test's own process. */
export function ownRunEntry(extra: Partial<RunEntry>): RunEntry {
	return runEntry({
		pid: process.pid,
		processIdentity: readProcessIdentity(process.pid),
		...extra,
	});
}

/** A ready app on `http://localhost:<port>`, as a run lists it. */
export function runApp(
	name: string,
	port: number,
	extra: Partial<RunAppEntry> = {},
): RunAppEntry {
	const url = `http://localhost:${port}`;
	return { name, port, url, loopbackUrl: url, status: "ready", ...extra };
}

/**
 * A live run of `kanpla-backend` at `root`, owned by the test's own process so
 * that it reads as running, with a ready `core` app on 8180: the sibling repo
 * the link and sibling-lookup tests resolve.
 */
export function siblingRun(
	extra: Partial<RunEntry> & { root: string },
): RunEntry {
	return runEntry({
		sessionId: crypto.randomUUID(),
		projectPrefix: "kanpla-backend",
		projectName: "kanpla-backend-main",
		pid: process.pid,
		startedAt: "2026-11-26T10:00:00.000Z",
		updatedAt: "2026-11-26T10:00:00.000Z",
		cli: { program: process.execPath },
		apps: [runApp("core", 8180)],
		...extra,
	});
}
