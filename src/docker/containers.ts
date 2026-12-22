import { isString } from "hanzio";
import { parseContainerState } from "../container-runtime/container-state";
import {
	cliFailure,
	type RuntimeCliOptions,
	type RuntimeCliResult,
} from "../container-runtime/runtime-cli";
import type { RuntimeContainer } from "../container-runtime/types";
import {
	arrayOf,
	type Guarded,
	isFiniteNumber,
	nullable,
	object,
	optional,
	recordOf,
} from "../core/json-shape";
import { BUNCARGO_LABELS } from "../docker-compose/interpolate";
import { dockerUnixSocketPath, runDocker, runDockerAsync } from "./binary";
import { askDockerEngine } from "./engine";

const LABELS = [
	"com.docker.compose.project",
	"com.docker.compose.oneoff",
	BUNCARGO_LABELS.project,
	BUNCARGO_LABELS.root,
	BUNCARGO_LABELS.worktree,
	BUNCARGO_LABELS.service,
	BUNCARGO_LABELS.serviceHash,
] as const;

/**
 * Docker's one container listing: every container, buncargo's or not, with
 * the state, the status line, the published ports and the labels buncargo
 * reads. Service states, port owners, the inventory and a service's state are
 * all projections of it (`container-runtime/containers.ts`).
 *
 * `--all` with the state, so whether a container holds its ports is decided by
 * `isContainerLive` like everywhere else rather than by `docker ps`'s default
 * filter: a paused or restarting container keeps, or takes back, its ports.
 */
export const DOCKER_LIST_ARGS = [
	"ps",
	"--all",
	"--format",
	[
		"{{.ID}}",
		"{{.Names}}",
		"{{.State}}",
		"{{.Status}}",
		"{{.Ports}}",
		...LABELS.map((label) => `{{.Label "${label}"}}`),
	].join("\t"),
];

/**
 * Docker reports its healthcheck inside the human-readable status, as
 * `Up 3 minutes (healthy)`.
 *
 * Absent for a container with no healthcheck, which has to read as "cannot
 * tell" rather than "unhealthy": the caller uses this to skip a probe, and
 * skipping one on a false positive would advertise a service that is not up.
 */
export function parseDockerHealth(status: string): boolean | undefined {
	if (status.includes("(healthy)")) return true;
	if (status.includes("(unhealthy)")) return false;
	return undefined;
}

/**
 * The exit code Docker's human-readable status carries for a container that
 * stopped or is between restarts: `Exited (137) 3 minutes ago`,
 * `Restarting (1) 2 seconds ago`. Negative when Docker could not collect one
 * (`Exited (-1)`).
 */
export function parseDockerExitCode(status: string): number | undefined {
	const code = /^(?:exited|restarting) \((-?\d+)\)/i.exec(status.trim())?.[1];
	return code === undefined ? undefined : Number(code);
}

/**
 * Every host port a `{{.Ports}}` field publishes, and the container port
 * behind each that differs from it.
 *
 * The field is a comma-separated list of `<address>:<host>-><container>/<proto>`
 * entries, a range as `<address>:8000-8002->8000-8002/tcp`, and unpublished
 * ports as a bare `5432/tcp`. Only the mapped ones are reachable from the
 * host, so only those can be holding one of ours.
 */
export function parseDockerPorts(portsField: string) {
	const ports = new Set<number>();
	const targetPorts: Record<number, number> = {};
	for (const [, first, last = first, target] of portsField.matchAll(
		/:(\d{1,5})(?:-(\d{1,5}))?->(\d{1,5})/g,
	)) {
		// A range maps position by position.
		const shift = Number(target) - Number(first);
		for (let port = Number(first); port <= Number(last); port++) {
			if (port === 0) continue;
			ports.add(port);
			if (shift !== 0) targetPorts[port] = port + shift;
		}
	}
	return { ports: [...ports], targetPorts };
}

/** One line of {@link DOCKER_LIST_ARGS} output, or undefined for one without an id. */
function parseDockerContainer(line: string): RuntimeContainer | undefined {
	const [id, name, state = "", status = "", portsText = "", ...labels] = line
		.replace(/\r$/, "")
		.split("\t");
	if (!id) return undefined;

	const [composeProject, oneOff, project, root, worktree, service, hash] =
		labels;

	return {
		id,
		name: name || id,
		state: parseContainerState(state),
		runtimeState: state,
		status,
		healthy: parseDockerHealth(status),
		exitCode: parseDockerExitCode(status),
		...parseDockerPorts(portsText),
		portsText,
		labels: {
			composeProject: composeProject || undefined,
			project: project || undefined,
			root: root || undefined,
			worktree: worktree || undefined,
			// A `compose run` container carries the service's labels without
			// being its replica.
			service: oneOff === "True" ? undefined : service || undefined,
			serviceHash: hash || undefined,
		},
	};
}

/** The containers of {@link DOCKER_LIST_ARGS} output, one a line. */
function parseListing(lines: readonly string[]): RuntimeContainer[] {
	return lines.flatMap((line) => parseDockerContainer(line) ?? []);
}

function containersFrom(result: RuntimeCliResult): RuntimeContainer[] {
	// A daemon that cannot answer throws: "no containers" is something the
	// watch and the sweep act on, and "could not ask" must not read as it.
	if (!result.ok) throw new Error(cliFailure(result, "docker ps"));

	return parseListing(result.stdout.split("\n"));
}

/** The Engine's own container listing, as far as {@link listLineOf} reads it. */
const isEngineListing = arrayOf(
	object({
		Id: isString,
		Names: arrayOf(isString),
		State: isString,
		Status: isString,
		Ports: nullable(
			arrayOf(
				object({
					IP: optional(isString),
					PrivatePort: isFiniteNumber,
					PublicPort: optional(isFiniteNumber),
					Type: isString,
				}),
			),
		),
		Labels: nullable(recordOf(isString)),
	}),
);

/**
 * A container the Engine lists as the {@link DOCKER_LIST_ARGS} line `docker ps`
 * prints for it, but for the order and the grouping of its ports.
 */
function listLineOf(
	container: Guarded<typeof isEngineListing>[number],
): string {
	const { Id, State, Status, Labels } = container;
	// A name with a slash inside is the alias another container links it by.
	const names = container.Names.map((name) => name.replace(/^\//, ""));
	const name = names.find((each) => !each.includes("/")) ?? names.join();
	const ports = (container.Ports ?? []).map((port) => {
		const { IP = "", PublicPort } = port;
		const target = `${port.PrivatePort}/${port.Type}`;
		const address = IP.includes(":") ? `[${IP}]` : IP;
		return PublicPort ? `${address}:${PublicPort}->${target}` : target;
	});
	return [
		Id.slice(0, 12),
		name,
		State,
		Status,
		ports.join(", "),
		...LABELS.map((label) => Labels?.[label]),
	].join("\t");
}

/** Every container, in one blocking `docker ps`. Throws when Docker cannot answer. */
export function listDockerContainers(): RuntimeContainer[] {
	return containersFrom(runDocker(undefined, DOCKER_LIST_ARGS));
}

/**
 * {@link listDockerContainers}, cancellable, and of one `project` when asked.
 *
 * A project's few containers take the Engine a few milliseconds, so there
 * starting `docker` would be nearly all of the wait. Asked of this machine's
 * own Engine only: behind any other, a port another project's container holds
 * can bind here, and nothing but the full listing shows it.
 */
export async function listDockerContainersAsync(
	binary?: string,
	options: Pick<RuntimeCliOptions, "signal" | "timeoutMs"> & {
		project?: string;
	} = {},
): Promise<RuntimeContainer[]> {
	const list = async (...filter: string[]) =>
		containersFrom(
			await runDockerAsync(binary, [...DOCKER_LIST_ARGS, ...filter], options),
		);
	const unix = options.project ? dockerUnixSocketPath(binary) : undefined;
	if (!unix) return list();

	const label = `${BUNCARGO_LABELS.project}=${options.project}`;
	const filters = encodeURIComponent(JSON.stringify({ label: [label] }));
	const path = `/containers/json?all=1&filters=${filters}`;
	const listed = await askDockerEngine(unix, path, isEngineListing, options);
	return listed
		? parseListing(listed.map(listLineOf))
		: list("--filter", `label=${label}`);
}
