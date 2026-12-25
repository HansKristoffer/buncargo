import { typedSwitch } from "hanzio";
import { envName } from "../../core/ports";
import type {
	BuiltInHealthCheck,
	DockerComposeHealthcheckRaw,
	HealthCheckFn,
	ResolvedComposeService,
} from "../../types";

/**
 * Fast while the container starts, so a job waiting on `service_healthy` goes
 * on at once, and slow after the first pass: every probe starts a process in
 * the container, for as long as it lives. An engine that knows no
 * `start_interval` gets `docker/start-interval.ts`'s version of these.
 */
export const DEFAULT_HEALTHCHECK_SETTINGS = {
	interval: "10s",
	timeout: "5s",
	retries: 3,
	start_period: "30s",
	start_interval: "250ms",
} as const;

/**
 * A value typed into a preset option, written so Compose reads it literally:
 * Compose interpolates every `$` in the file, while the connection URL is
 * built from the raw value.
 */
export function composeLiteral(value: string): string {
	return value.replaceAll("$", () => "$$");
}

/**
 * The ports a preset's container listens on, which are also its default host
 * ports. A service without a preset listens on the host ports it publishes.
 */
export interface ContainerPorts {
	port: number;
	secondaryPort?: number;
}

/** One port buncargo publishes for a service, in both of its forms. */
export interface PortBinding {
	/** The port map key: the service's own, or `<service>Secondary`. */
	portKey: string;
	containerPort: number;
	/** On the claimed host port, through its `<NAME>_PORT` variable. */
	claimed: string;
	/** On a host port the runtime picks (`127.0.0.1::5432`). */
	assigned: string;
}

/**
 * A service's published ports, on its `bind` address. Compose would
 * otherwise publish on every interface, where another machine reaches a
 * database with its default credentials.
 */
export function portBindings(
	serviceKey: string,
	config: ResolvedComposeService,
	containerPorts?: ContainerPorts,
): PortBinding[] {
	if (config.kind !== "container") return [];

	// An IPv6 address is bracketed, so its colons do not split the entry.
	const host = config.bind.includes(":") ? `[${config.bind}]` : config.bind;
	const binding = (
		portKey: string,
		hostPort: number,
		containerPort: number,
	): PortBinding => ({
		portKey,
		containerPort,
		claimed: `${host}:\${${envName(portKey)}_PORT:-${hostPort}}:${containerPort}`,
		assigned: `${host}::${containerPort}`,
	});

	const bindings = [
		binding(serviceKey, config.port, containerPorts?.port ?? config.port),
	];
	if (config.secondaryPort !== undefined) {
		bindings.push(
			binding(
				`${serviceKey}Secondary`,
				config.secondaryPort,
				containerPorts?.secondaryPort ?? config.secondaryPort,
			),
		);
	}

	return bindings;
}

/** A service's `ports` entries on its claimed host ports. */
export function getDefaultPortBindings(
	serviceKey: string,
	config: ResolvedComposeService,
	containerPorts?: ContainerPorts,
): string[] {
	return portBindings(serviceKey, config, containerPorts).map(
		({ claimed }) => claimed,
	);
}

/**
 * The Compose healthcheck for a service's `healthCheck`. A function is
 * buncargo's own probe, run from the host, so Compose gets the preset's
 * default check (`fallback`) in its place.
 */
export function resolveHealthcheck(
	healthCheck: BuiltInHealthCheck | HealthCheckFn | false,
	fallback: BuiltInHealthCheck | false,
	options: { internalPort: number; user?: string },
): DockerComposeHealthcheckRaw | undefined {
	const check = typeof healthCheck === "function" ? fallback : healthCheck;
	if (check === false) return undefined;

	return typedSwitch(check, {
		// The image's bootstrap server accepts Unix sockets before TCP is ready.
		pg_isready: () => ({
			test: [
				"CMD-SHELL",
				`pg_isready -h 127.0.0.1 -U ${options.user ?? "postgres"}`,
			],
			...DEFAULT_HEALTHCHECK_SETTINGS,
		}),
		"redis-cli": () => ({
			test: ["CMD", "redis-cli", "ping"],
			...DEFAULT_HEALTHCHECK_SETTINGS,
		}),
		http: () => ({
			test: [
				"CMD-SHELL",
				`wget -qO- http://127.0.0.1:${options.internalPort}/ping || exit 1`,
			],
			...DEFAULT_HEALTHCHECK_SETTINGS,
		}),
		// A TCP connect is what buncargo's own readiness poll does from the host
		// (`isTcpPortOpen`). There is no portable in-container equivalent, since `nc`
		// and `/dev/tcp` are both missing from common base images, so emit no
		// compose healthcheck rather than the preset's, which the caller opted out of.
		tcp: () => undefined,
	});
}
