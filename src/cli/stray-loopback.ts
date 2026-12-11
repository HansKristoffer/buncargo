import { declaredCheckoutFiles } from "../core/checkout-files";
import { readEnvOverrides } from "../core/env-overrides";
import { linkedPortsOf } from "../core/links";
import {
	findStrayLoopbackUrls,
	isDotenvPath,
	readDotenvFile,
	type StrayLoopbackUrl,
} from "../core/loopback-env";
import { allocatedExtraPorts } from "../core/port-allocation";
import { canBindPort } from "../core/process/port-probe";
import type { AnyDevEnvironment, ResolvedLink } from "../types";

/**
 * Loopback URLs in this checkout's overrides, dotenv checkout files and
 * computed environment that point outside its port block: at a port nothing
 * serves, or at another checkout's.
 */
export function strayLoopbackUrls(
	env: AnyDevEnvironment,
	links: Readonly<Record<string, ResolvedLink | undefined>> = env.links,
): StrayLoopbackUrl[] {
	const dotenvFiles = declaredCheckoutFiles(env.checkoutFiles).filter((file) =>
		isDotenvPath(file.path),
	);

	return findStrayLoopbackUrls({
		sources: [
			{ source: "buncargo env set", values: readEnvOverrides(env.root) },
			...dotenvFiles.map((file) => ({
				source: file.path,
				values: readDotenvFile(env.root, file.path),
			})),
			{
				source: "the injected environment",
				values: env.buildEnvVars() as Record<string, string>,
			},
		],
		ports: env.ports as Record<string, number>,
		extraPorts: allocatedExtraPorts(
			env.apps,
			env.ports as Record<string, number>,
			env.portMode,
		),
		allowedPorts: linkedPortsOf(links),
		isListening: (port) => !canBindPort(port),
	});
}
