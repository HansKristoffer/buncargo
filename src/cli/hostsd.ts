/**
 * Entrypoint of the named-hosts daemon as a system service, bundled into the
 * file `core/hosts/daemon-bundle.ts` installs. Keep its import graph narrow.
 */

import { runHostsDaemon } from "../core/hosts/daemon";
import { writeStderrSync } from "../core/stderr";

runHostsDaemon({ service: true }).catch((error: unknown) => {
	const message =
		error instanceof Error ? error.stack || error.message : String(error);
	writeStderrSync(`[buncargo hosts] daemon exited: ${message}`);
	process.exit(1);
});
