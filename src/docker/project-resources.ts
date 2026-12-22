import { getErrorMessage } from "hanzio";
import { isContainerLive } from "../container-runtime/container-state";
import { cliFailure } from "../container-runtime/runtime-cli";
import type {
	ComposeProjectResource,
	ComposeProjectResourceKind,
	ComposeProjectResources,
} from "../container-runtime/types";
import { runDockerAsync } from "./binary";
import { listDockerContainersAsync } from "./containers";

/**
 * Listing and removing Compose projects' resources, for
 * `buncargo prune --project`.
 *
 * By Compose's own project label rather than buncargo's: a stack's volumes
 * carry no buncargo label (see `volumes.ts`), and a container in a project
 * that lacks one is exactly what the prune has to notice and leave alone.
 * Containers come from the one `docker ps` listing; volumes and networks are
 * listed by that label, anonymous volumes included.
 */

const PROJECT = '{{.Label "com.docker.compose.project"}}';
const FILTER = ["--filter", "label=com.docker.compose.project"];

async function resourcesAsync(
	command: "volume" | "network",
	binary?: string,
): Promise<ComposeProjectResource[]> {
	const args = [command, "ls", ...FILTER, "--format", `{{.Name}}\t${PROJECT}`];
	const result = await runDockerAsync(binary, args, { timeoutMs: 30_000 });
	if (!result.ok) {
		const reason = result.stderr.trim() || `exit ${result.exitCode}`;
		throw new Error(`docker ${command} failed: ${reason}`);
	}

	return result.stdout
		.trim()
		.split("\n")
		.flatMap((line) => {
			const [name, project] = line.split("\t");
			return name && project ? [{ name, project }] : [];
		});
}

export async function listDockerComposeProjectResources(
	binary?: string,
): Promise<ComposeProjectResources> {
	const [containers, volumes, networks] = await Promise.all([
		listDockerContainersAsync(binary, { timeoutMs: 30_000 }).catch((error) => {
			throw new Error(`docker ps failed: ${getErrorMessage(error)}`);
		}),
		resourcesAsync("volume", binary),
		resourcesAsync("network", binary),
	]);
	return {
		containers: containers.flatMap(({ id, state, labels }) =>
			labels.composeProject
				? [
						{
							id,
							project: labels.composeProject,
							running: isContainerLive(state),
							root: labels.root ?? "",
						},
					]
				: [],
		),
		volumes,
		networks,
	};
}

const REMOVE: Record<ComposeProjectResourceKind, string[]> = {
	container: ["rm"],
	volume: ["volume", "rm"],
	network: ["network", "rm"],
};

export async function removeDockerComposeProjectResource(
	kind: ComposeProjectResourceKind,
	name: string,
	binary?: string,
): Promise<string | undefined> {
	const result = await runDockerAsync(binary, [...REMOVE[kind], name], {
		timeoutMs: 30_000,
	});
	if (result.ok) return undefined;
	return cliFailure(result, `docker ${REMOVE[kind].join(" ")}`);
}
