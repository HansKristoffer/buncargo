/**
 * Check if a process is alive by sending signal 0.
 *
 * `EPERM` means the process exists and we are not allowed to signal it: the
 * ordinary answer when an unelevated CLI asks about the root hosts daemon.
 * Reading it as "dead" would break the daemon's registry lock and prune routes
 * owned by root processes. `ESRCH`, and anything else, is treated as gone.
 */
export function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}
