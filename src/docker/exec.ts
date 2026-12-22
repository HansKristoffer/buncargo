import type { ExecInServiceRequest } from "../container-runtime/types";
import { remainingTime } from "../core/deadline";
import { DEFAULT_DOCKER_BINARY, runDockerAsync } from "./binary";

/**
 * The id of the service's running container: Compose exec's default replica,
 * one-off run containers excluded. Resolved by labels on every call, not from
 * a guessed name or a cached id, so custom names, aliases and container
 * recreation still target the right one.
 */
async function findServiceContainer(
	request: Omit<ExecInServiceRequest, "command">,
	binary: string | undefined,
	timeoutMs: number,
): Promise<string | undefined> {
	const labels = [
		`com.docker.compose.project=${request.projectName}`,
		`com.docker.compose.service=${request.serviceName}`,
		"com.docker.compose.oneoff=False",
		"com.docker.compose.container-number=1",
	];
	const filters = labels.flatMap((label) => ["--filter", `label=${label}`]);
	const listed = await runDockerAsync(
		binary,
		["ps", ...filters, "--format", "{{.ID}}"],
		{ cwd: request.root, signal: request.signal, timeoutMs },
	);
	if (!listed.ok) return undefined;

	const ids = listed.stdout.trim().split(/\s+/);
	return ids.length === 1 ? ids[0] : undefined;
}

/** `docker exec -i[t] <id> …` for the service's running container. */
export async function dockerInteractiveExecArgv(
	request: Omit<ExecInServiceRequest, "timeoutMs"> & { tty: boolean },
	binary?: string,
): Promise<string[] | undefined> {
	const id = await findServiceContainer(request, binary, 10_000);
	if (!id) return undefined;

	return [
		binary ?? DEFAULT_DOCKER_BINARY,
		"exec",
		"-i",
		...(request.tty ? ["-t"] : []),
		id,
		...request.command,
	];
}

/**
 * Probe the running container directly. Compose reparses the whole project on
 * every exec and can take longer than the probe's two-second budget even when
 * Postgres is ready. The lookup and the exec share that budget.
 */
export async function execInDockerService(
	request: ExecInServiceRequest,
	binary?: string,
): Promise<boolean> {
	const deadline = performance.now() + (request.timeoutMs ?? 2000);
	const id = await findServiceContainer(
		request,
		binary,
		remainingTime(deadline),
	);
	if (!id || remainingTime(deadline) === 0) return false;

	const result = await runDockerAsync(
		binary,
		["exec", id, ...request.command],
		{
			cwd: request.root,
			signal: request.signal,
			timeoutMs: remainingTime(deadline),
		},
	);
	return result.ok;
}
