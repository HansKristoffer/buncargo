/**
 * Entrypoint for the named-hosts daemon when it runs as a system service.
 *
 * This is bundled to a single self-contained `dist/hostsd.js` and copied to a
 * root-owned directory at install time. The full CLI cannot be used for that:
 * `dist/cli/bin.js` is code-split across sibling chunks inside a project's
 * `node_modules`, and macOS denies a root daemon any path under `~/Documents`,
 * so launchd cannot even read it.
 *
 * Keep the import graph here as narrow as the daemon needs.
 */

import { logDaemonError, runHostsDaemon } from "../core/hosts/daemon";

runHostsDaemon({ service: true }).catch((error: unknown) => {
	const message =
		error instanceof Error ? error.stack || error.message : String(error);
	// Unbuffered: the service log is a file, and a buffered write would be
	// lost on the exit below.
	logDaemonError(`[buncargo hosts] daemon exited: ${message}`);
	process.exit(1);
});
