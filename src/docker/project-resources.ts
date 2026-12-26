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
 * `buncargo prune --project`. By Compose's own project label: volumes carry
 * none of buncargo's, and a container without one is what the prune has to
 * notice and leave alone.
 */

const PROJECT = '{{.Label "com.docker.compose.project"}}';

/** Every Compose project's volumes or networks, or exactly `project`'s. */
export async function listDockerComposeResources(
	command: "volume" | "network",
	binary?: string,
	{ project, signal }: { project?: string; signal?: AbortSignal } = {},
): Promise<ComposeProjectResource[]> {
	const label = "label=com.docker.compose.project";
	const filter = project === undefined ? label : `${label}=${project}`;
	const result = await runDockerAsync(
		binary,
		[command, "ls", "--filter", filter, "--format", `{{.Name}}\t${PROJECT}`],
		{ signal, timeoutMs: 30_000 },
	);
	if (!result.ok) throw new Error(cliFailure(result, `docker ${command} ls`));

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
		listDockerContainersAsync(binary, { timeoutMs: 30_000 }),
		listDockerComposeResources("volume", binary),
		listDockerComposeResources("network", binary),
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
