import { resolve } from "node:path";
import { isString } from "hanzio";
import type { ContainerUpRequest } from "../container-runtime/types";
import { object } from "../core/json-shape";
import { writeFileAtomicSync } from "../core/registry-file";
import { type ComposeDocument, composeToYaml } from "../docker-compose";
import { dockerUnixSocketPath, runDockerAsync } from "./binary";
import { askDockerEngine } from "./engine";

/**
 * The first Engine API with a healthcheck `start_interval` (Docker 25). For
 * an older one Compose refuses the whole `up` rather than ignore the key;
 * Podman 5 answers as 1.41.
 */
const START_INTERVAL_API = "1.44";

/** How often a check may fail in a row at the fast pace: 5 s of 250 ms. */
const FAST_RETRIES = 20;

const isEngineVersion = object({ ApiVersion: isString });

/** The Engine's API version, over its socket where there is one to ask. */
async function engineApiVersion(
	binary: string | undefined,
	signal: AbortSignal | undefined,
): Promise<string | undefined> {
	const unix = dockerUnixSocketPath(binary);
	const answer =
		unix &&
		(await askDockerEngine(unix, "/version", isEngineVersion, { signal }));
	if (answer) return answer.ApiVersion;

	const args = ["version", "--format", "{{.Server.APIVersion}}"];
	const result = await runDockerAsync(binary, args, { signal });
	return result.ok ? result.stdout.trim() : undefined;
}

/** Whether an API version is known to be older than `start_interval`. */
function lacksStartInterval(apiVersion: string | undefined): boolean {
	if (!apiVersion || !/^\d+\.\d+$/.test(apiVersion)) return false;
	return Bun.semver.order(`${apiVersion}.0`, `${START_INTERVAL_API}.0`) < 0;
}

/**
 * The model with each `start_interval` as the check's only pace, which is how
 * such an engine has to run it for a waiting job to go on at once.
 */
function withoutStartInterval(model: ComposeDocument): ComposeDocument {
	const services = { ...model.services };
	for (const [name, service] of Object.entries(services)) {
		if (service.healthcheck?.start_interval === undefined) continue;

		const { start_interval, ...healthcheck } = service.healthcheck;
		services[name] = {
			...service,
			healthcheck: {
				...healthcheck,
				interval: start_interval,
				retries: Math.max(healthcheck.retries ?? 0, FAST_RETRIES),
			},
		};
	}

	return { ...model, services };
}

/**
 * The compose file to start from: the generated one, or a copy beside it
 * without `start_interval` for an engine that has none. Beside it, because
 * Compose reads relative paths from the file's directory.
 */
export async function composeFileForEngine(
	request: ContainerUpRequest,
	binary: string | undefined,
): Promise<string | undefined> {
	const { composeFile, model, root, signal } = request;
	const usesStartInterval = Object.values(model.services).some(
		(service) => service.healthcheck?.start_interval !== undefined,
	);
	if (!composeFile || !usesStartInterval) return composeFile;
	if (!lacksStartInterval(await engineApiVersion(binary, signal))) {
		return composeFile;
	}

	const copy = `${composeFile.replace(/\.ya?ml$/, "")}.no-start-interval.yml`;
	writeFileAtomicSync(
		resolve(root, copy),
		composeToYaml(withoutStartInterval(model)),
		{ mode: 0o600 },
	);
	return copy;
}
