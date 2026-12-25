import { isRecord, safeJsonParse, toArray } from "hanzio";
import { parseContainerState } from "../container-runtime/container-state";
import {
	cliFailure,
	type RuntimeCliResult,
} from "../container-runtime/runtime-cli";
import type {
	ContainerLogsRequest,
	RuntimeContainer,
} from "../container-runtime/types";
import { BUNCARGO_LABELS } from "../docker-compose/interpolate";
import type { AppleContainerCli } from "./cli";

interface PublishedPort {
	hostAddress: string;
	hostPort: number;
	containerPort: number;
	protocol: string;
	/** Consecutive ports from `hostPort` a range publishes. */
	count: number;
}

function readString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** A string before Apple container 1.0, an object since. */
function readState(status: unknown): string {
	const state = isRecord(status) ? status.state : status;
	return readString(state) ?? "unknown";
}

function readPort(entry: unknown): PublishedPort[] {
	if (!isRecord(entry)) return [];

	const { hostPort, containerPort, count } = entry;
	if (typeof hostPort !== "number" || typeof containerPort !== "number") {
		return [];
	}

	return [
		{
			hostAddress: readString(entry.hostAddress) ?? "0.0.0.0",
			hostPort,
			containerPort,
			protocol: readString(entry.proto) ?? "tcp",
			count: typeof count === "number" ? count : 1,
		},
	];
}

function readAddress(source: Record<string, unknown>): string | undefined {
	const status = isRecord(source.status) ? source.status : undefined;
	const networks = Array.isArray(status?.networks) ? status.networks : [];
	for (const network of networks) {
		if (!isRecord(network)) continue;
		// "192.168.64.5/24"; the key is `address` before 1.0.
		const address = readString(network.ipv4Address ?? network.address);
		if (address) return address.split("/")[0];
	}
	return undefined;
}

/** Every container in a `container ls` listing, or undefined for output not JSON. */
export function parseAppleContainers(
	stdout: string,
): RuntimeContainer[] | undefined {
	const trimmed = stdout.trim();
	if (!trimmed) return [];

	const parsed = safeJsonParse(trimmed);
	if (!parsed.ok) return undefined;

	return toArray(parsed.data).filter(isRecord).flatMap(toRuntimeContainer);
}

/** Everything, filtered here: `ls --label` exists only from Apple container 1.8. */
export const LIST_ARGS = ["ls", "--all", "--format", "json"];

/**
 * What one `container ls --all` listed, or undefined when it did not answer.
 * Never read that as empty: `up` would collide with a container that is there.
 */
export function listedContainers(
	result: RuntimeCliResult,
): RuntimeContainer[] | undefined {
	return result.ok ? parseAppleContainers(result.stdout) : undefined;
}

function formatPublishedPorts(ports: PublishedPort[]): string {
	return ports
		.map(
			({ hostAddress, hostPort, containerPort, protocol }) =>
				`${hostAddress}:${hostPort}->${containerPort}/${protocol}`,
		)
		.join(", ");
}

/** One listed container in buncargo's words, or none for an entry with no id. */
function toRuntimeContainer(
	entry: Record<string, unknown>,
): RuntimeContainer[] {
	const configuration = isRecord(entry.configuration)
		? entry.configuration
		: {};
	const id = readString(configuration.id) ?? readString(entry.id);
	if (!id) return [];

	const state = readState(entry.status);
	const ports = toArray(configuration.publishedPorts).flatMap(readPort);
	const { labels } = configuration;
	const label = (name: string) =>
		isRecord(labels) ? readString(labels[name]) : undefined;

	const published = ports.flatMap((port) =>
		Array.from({ length: port.count }, (_, offset) => ({
			host: port.hostPort + offset,
			target: port.containerPort + offset,
		})),
	);

	return [
		{
			id,
			name: id,
			state: parseContainerState(state),
			runtimeState: state,
			status: state,
			ports: published.map(({ host }) => host),
			targetPorts: Object.fromEntries(
				published
					.filter(({ host, target }) => target !== host)
					.map(({ host, target }) => [host, target]),
			),
			address: readAddress(entry),
			portsText: formatPublishedPorts(ports),
			labels: {
				// Apple has no Compose: its project label is the project both ways.
				composeProject: label(BUNCARGO_LABELS.project),
				project: label(BUNCARGO_LABELS.project),
				root: label(BUNCARGO_LABELS.root),
				worktree: label(BUNCARGO_LABELS.worktree),
				service: label(BUNCARGO_LABELS.service),
				serviceHash: label(BUNCARGO_LABELS.serviceHash),
			},
		},
	];
}

/** Every container, in one `container ls`. Throws when the runtime cannot answer. */
export async function appleContainers(
	cli: AppleContainerCli,
	signal?: AbortSignal,
): Promise<RuntimeContainer[]> {
	const result = await cli.runAsync(LIST_ARGS, { signal, timeoutMs: 10_000 });
	const containers = listedContainers(result);
	if (containers) return containers;

	throw new Error(
		result.ok
			? "container ls printed something not JSON"
			: cliFailure(result, "container ls"),
	);
}

/** `container logs` of one container, or empty when Apple won't say. */
export async function appleContainerLogs(
	cli: AppleContainerCli,
	request: ContainerLogsRequest,
): Promise<string> {
	try {
		const logs = await cli.runAsync(
			["logs", "-n", String(request.tail), request.id],
			{ signal: request.signal, timeoutMs: request.timeoutMs },
		);
		return logs.ok ? logs.stdout.trim() : "";
	} catch {
		// Logs only enrich a diagnosis, so a failed read must not hide the
		// container state the caller already has.
		return "";
	}
}
