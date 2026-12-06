import { resolve } from "node:path";
import { isRecord } from "hanzio";
import { readJsonDocumentSync } from "../core/registry-file";
import type { AppConfig, ExpoAppOptions } from "../types";

/** What `buncargo expo sim` needs, resolved once at publish time into the run registry. */
export interface ExpoAppIdentity {
	/** Deep-link scheme of the development build, `exp+<slug>` when the app declares none. */
	scheme?: string;
	/** `ios.bundleIdentifier`, when app.json declares it. */
	bundleId?: string;
	/** Simulator to clone the per-checkout device from. */
	simulator?: string;
}

type ExpoAppLike = Pick<AppConfig, "devCommand" | "cwd">;

/** The default for `expo()` without `apps`: an app whose `devCommand` runs `expo`. */
export function isExpoApp(config: ExpoAppLike | undefined): boolean {
	return (
		typeof config?.devCommand === "string" && /\bexpo\b/.test(config.devCommand)
	);
}

export function describeExpoApp(
	root: string,
	config: ExpoAppLike,
	options: ExpoAppOptions = {},
): ExpoAppIdentity {
	const app = readAppJson(resolve(root, config.cwd ?? "."));

	const declared = Array.isArray(app.scheme) ? app.scheme[0] : app.scheme;
	const scheme =
		options.scheme ??
		(typeof declared === "string" ? declared : undefined) ??
		(typeof app.slug === "string" ? `exp+${app.slug}` : undefined);
	const bundleId = isRecord(app.ios) ? app.ios.bundleIdentifier : undefined;

	return {
		...(scheme ? { scheme } : {}),
		...(typeof bundleId === "string" ? { bundleId } : {}),
		...(options.simulator ? { simulator: options.simulator } : {}),
	};
}

/** `app.json` only: `app.config.ts` needs evaluating, and the `scheme` option covers that case. */
function readAppJson(dir: string): Record<string, unknown> {
	const app = readJsonDocumentSync(resolve(dir, "app.json"), (parsed) =>
		isRecord(parsed) ? (parsed.expo ?? parsed) : undefined,
	);
	return isRecord(app) ? app : {};
}
