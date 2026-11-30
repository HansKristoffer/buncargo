/**
 * Record a folder of the suite's (its temp dir, or the `/tmp` one holding the
 * link to the project) as `root`'s, so `buncargo gc` removes it once the
 * checkout is deleted. Its name is only a hash of the root. A hub locator
 * naming a live pid marks it in use; firebase-tools 13 and 14 write none,
 * which is why `gc` also asks its worker sockets and the run registry.
 */
export async function registerFirebaseTempDir(
	path: string,
	root: string,
): Promise<void> {
	try {
		// Loaded here: its file lock must stay off the config load's imports.
		const { registerCheckoutTempDir } =
			await import("../core/checkout-temp-dirs");
		await registerCheckoutTempDir({
			path,
			root,
			owner: "firebase",
			pidFiles: ["hub-*.json"],
		});
	} catch {
		// Never throws, so a spawn can fire it and move on.
	}
}
