import { join, resolve } from "node:path";
import { cliTool } from "../core/integration-cli";

/**
 * `firebase-tools`, looked up in the workdir, then the root. Run directly
 * rather than through `npx` or `bunx`, which forward the stop signal a second
 * time: the CLI reads a second signal as "exit now, skip the export".
 *
 * The tested range is where what the integration relies on (the `--config`
 * project directory, the hub's locator file, one clean shutdown per signal)
 * has held.
 */
export const firebaseCli = cliTool({
	name: "firebase",
	versionArgs: ["--version"],
	tested: { min: "13.0.0", below: "16.0.0" },
});

/** A selected CLI directory must never fall back to another install on PATH. */
export function firebaseCliAt(
	root: string,
	workdir: string,
	cliDir: string | undefined,
) {
	if (cliDir !== undefined) {
		const dir = resolve(root, cliDir);
		return { dirs: [dir], bin: join(dir, "node_modules", ".bin", "firebase") };
	}
	const dirs = [workdir, root];
	return { dirs, bin: firebaseCli.resolve(dirs) };
}
