import { existsSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { readBuiltBundle } from "../hosts/daemon-bundle";
import { writeFileAtomicSync } from "../registry-file";
import { sha256Hex } from "../sha256";
import { stateFilePath } from "../state-paths";

/** One immutable bundle serves both the publisher and receiver. It survives bunx cache eviction. */
export function installConnectBundle(): string {
	// The bar executes this immutable bundle directly, outside any installed package.
	const entry = process.argv[1];
	if (
		entry &&
		/^connectd(?:-[a-f0-9]+)?\.js$/.test(basename(entry)) &&
		existsSync(entry)
	) {
		return realpathSync(entry);
	}

	const contents = readBuiltBundle(
		"connectd.js",
		() =>
			"The Connection bundle is missing. Build Buncargo with bun run build or reinstall the CLI.",
	);
	const hash = sha256Hex(contents).slice(0, 16);
	const path = stateFilePath(`bin/connectd-${hash}.js`);
	if (!existsSync(path)) writeFileAtomicSync(path, contents, { mode: 0o600 });
	// Bun resolves script symlinks before setting argv[1]; coordinator comparisons must use that same path.
	return realpathSync(path);
}
