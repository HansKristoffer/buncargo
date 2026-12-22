import { isDefined, isRecord, safeJsonParse, toArray } from "hanzio";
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

/**
 * Reading Apple `container` inventory.
 *
 * `container ls` has no `--filter`, so every scoped question is answered by
 * listing once and filtering here. The JSON shape has moved between releases,
 * so each field is read defensively from the places it has been known to live
 * rather than against a fixed schema.
 */

interface PublishedPort {
	hostAddress?: string;
	hostPort: number;
	containerPort?: number;
	protocol?: string;
	/** Consecutive ports from `hostPort` a range publishes. Default 1. */
	count?: number;
}

function readString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readState(source: Record<string, unknown>): string {
	const status = source.status;
	if (typeof status === "string") return status;
	if (isRecord(status)) return readString(status.state) ?? "unknown";
	return readString(source.state) ?? "unknown";
}

function readPort(entry: unknown): PublishedPort | null {
	if (typeof entry === "string") {
		// "0.0.0.0:5433:5432/tcp" or "5433:5432"
		const [spec, protocol] = entry.split("/");
		const parts = (spec ?? "").split(":");
		const containerPort = Number.parseInt(parts.at(-1) ?? "", 10);
		const hostPort = Number.parseInt(parts.at(-2) ?? "", 10);
		if (!Number.isFinite(hostPort)) return null;

		return {
			hostAddress: parts.length > 2 ? parts[0] : undefined,
			hostPort,
			containerPort: Number.isFinite(containerPort) ? containerPort : undefined,
			protocol,
		};
	}

	if (!isRecord(entry)) return null;

	const hostPort = Number(entry.hostPort ?? entry.host_port ?? entry.host);
	if (!Number.isFinite(hostPort)) return null;

	const containerPort = Number(
		entry.containerPort ?? entry.container_port ?? entry.container,
	);
	const count = Number(entry.count);

	return {
		hostAddress: readString(entry.hostAddress ?? entry.host_address),
		hostPort,
		containerPort: Number.isFinite(containerPort) ? containerPort : undefined,
		protocol: readString(entry.protocol ?? entry.proto),
		...(Number.isInteger(count) && count > 1 ? { count } : {}),
	};
}

/** The first of these places that holds a port. */
function readPorts(...places: unknown[]): PublishedPort[] {
	for (const place of places) {
		if (!Array.isArray(place)) continue;
		const ports = place.map(readPort).filter(isDefined);
		if (ports.length > 0) return ports;
	}

	return [];
}

function readAddress(source: Record<string, unknown>): string | undefined {
	const status = isRecord(source.status) ? source.status : undefined;
	const networks = Array.isArray(status?.networks) ? status.networks : [];
	for (const network of networks) {
		if (!isRecord(network)) continue;
		// "192.168.64.5/24"
		const address = readString(network.ipv4Address ?? network.address);
		if (address) return address.split("/")[0];
	}
	return undefined;
}

/**
 * Every container in `container ls --format json` output, or undefined for
 * output that is not JSON at all: that is no inventory, and read as empty,
 * `up` would collide with every container that is there.
 */
export function parseAppleContainers(
	stdout: string,
): RuntimeContainer[] | undefined {
	const trimmed = stdout.trim();
	if (!trimmed) return [];

	const parsed = safeJsonParse(trimmed);
	if (!parsed.ok) return undefined;

	return toArray(parsed.data).filter(isRecord).flatMap(toRuntimeContainer);
}

export const LIST_ARGS = ["ls", "--all", "--format", "json"];

/**
 * What one `container ls --all` listed, or undefined when it could not be
 * asked. Callers act on the difference: "nothing there" lets the watch report
 * a removed container and `up` create one, while "could not ask" must change
 * nothing.
 */
export function listedContainers(
	result: RuntimeCliResult,
): RuntimeContainer[] | undefined {
	return result.ok ? parseAppleContainers(result.stdout) : undefined;
}

export function formatPublishedPorts(ports: PublishedPort[]): string {
	return ports
		.map((port) => {
			const address = port.hostAddress ?? "0.0.0.0";
			const target = port.containerPort ?? port.hostPort;
			const protocol = port.protocol ?? "tcp";
			return `${address}:${port.hostPort}->${target}/${protocol}`;
		})
		.join(", ");
}

/** One listed container in buncargo's words, or none for an entry with no id. */
function toRuntimeContainer(
	entry: Record<string, unknown>,
): RuntimeContainer[] {
	const configuration = isRecord(entry.configuration)
		? entry.configuration
		: {};
	const id =
		readString(configuration.id) ??
		readString(entry.id) ??
		readString(configuration.hostname);
	if (!id) return [];

	const state = readState(entry);
	const ports = readPorts(
		configuration.publishedPorts,
		configuration.published_ports,
		configuration.ports,
		entry.publishedPorts,
		entry.ports,
	);
	const labels = configuration.labels ?? entry.labels;
	const label = (name: string) =>
		isRecord(labels) ? readString(labels[name]) : undefined;

	const published = ports.flatMap((port) =>
		Array.from({ length: port.count ?? 1 }, (_, offset) => {
			const host = port.hostPort + offset;
			return { host, target: (port.containerPort ?? port.hostPort) + offset };
		}),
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
