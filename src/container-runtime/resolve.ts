import { typedSwitch } from "hanzio";
import {
	appleContainerRuntimeAdapter,
	isAppleContainerInstalled,
} from "../apple-container";
import {
	containerBinaryOverride,
	containerRuntimeOverride,
} from "../core/runtime-flags";
import { dockerRuntimeAdapter } from "../docker/adapter";
import type {
	ContainerRuntimeName,
	ContainerRuntimeSelection,
	DockerComposeGenerationOptions,
} from "../types";
import { isRuntimeUp } from "./containers";
import {
	CONTAINER_RUNTIME_SELECTIONS,
	DEFAULT_CONTAINER_RUNTIME,
	isContainerRuntimeSelection,
} from "./names";
import type { ContainerRuntimeAdapter } from "./types";

export interface ResolveContainerRuntimeOptions {
	/** `--runtime`, the highest precedence source. */
	flag?: string;
	docker?: DockerComposeGenerationOptions;
	env?: NodeJS.ProcessEnv;
	/** Whether Apple `container` is installed. Injected by tests. */
	appleInstalled?: () => boolean;
}

function assertSelection(
	value: string,
	source: string,
): ContainerRuntimeSelection {
	if (!isContainerRuntimeSelection(value)) {
		const choices = CONTAINER_RUNTIME_SELECTIONS.map((name) => `"${name}"`);
		throw new Error(
			`${source} "${value}" is invalid. Use ${choices.join(", ")}.`,
		);
	}

	return value;
}

/**
 * Which runtime was asked for, before checking whether it is usable. The
 * default is not `"auto"`: installing a binary must not move a project onto
 * the other runtime's volumes.
 */
export function resolveContainerRuntimeSelection(
	options: ResolveContainerRuntimeOptions = {},
): ContainerRuntimeSelection {
	const { flag, docker, env = process.env } = options;

	if (flag !== undefined) {
		return assertSelection(flag, "--runtime");
	}

	const fromEnv = containerRuntimeOverride(env);
	if (fromEnv !== undefined) {
		return assertSelection(fromEnv, "BUNCARGO_CONTAINER_RUNTIME");
	}

	return docker?.runtime ?? DEFAULT_CONTAINER_RUNTIME;
}

export interface ContainerRuntimeAdapterOptions {
	/** Path to the runtime's binary. */
	binary?: string;
}

/**
 * Which binary the selected runtime should be executed as. Nothing under
 * `"auto"`: the one override belongs to neither runtime yet, and Apple's
 * would be probed by running whatever `docker` was pinned to.
 */
export function resolveContainerRuntimeBinary(
	options: ResolveContainerRuntimeOptions = {},
): string | undefined {
	if (resolveContainerRuntimeSelection(options) === "auto") return undefined;

	return (
		options.docker?.binary ??
		containerBinaryOverride(options.env ?? process.env)
	);
}

export function getContainerRuntimeAdapter(
	name: ContainerRuntimeName,
	options: ContainerRuntimeAdapterOptions = {},
): ContainerRuntimeAdapter {
	return typedSwitch(name, {
		docker: () => dockerRuntimeAdapter(options),
		apple: () => appleContainerRuntimeAdapter(options),
	});
}

/**
 * Resolve the selection to a concrete backend, whether or not it is up.
 * `"auto"` asks whether Apple is installed, not running: its service is down
 * after every reboot, and picking Docker then would leave the project's data
 * behind.
 */
export function resolveContainerRuntime(
	options: ResolveContainerRuntimeOptions = {},
): ContainerRuntimeAdapter {
	const selection = resolveContainerRuntimeSelection(options);
	const binary = resolveContainerRuntimeBinary(options);

	if (selection !== "auto") {
		return getContainerRuntimeAdapter(selection, { binary });
	}

	const appleInstalled = options.appleInstalled ?? isAppleContainerInstalled;
	return getContainerRuntimeAdapter(appleInstalled() ? "apple" : "docker");
}

/** Every backend that could run containers on this machine right now. */
export function availableContainerRuntimes(
	options: ContainerRuntimeCandidateOptions = {},
): ContainerRuntimeAdapter[] {
	return containerRuntimeCandidates(options).filter(isRuntimeUp);
}

export type ContainerRuntimeCandidateOptions =
	ContainerRuntimeAdapterOptions & {
		/** The backend `binary` belongs to. Defaults to the environment's selection. */
		runtime?: ContainerRuntimeName;
		env?: NodeJS.ProcessEnv;
	};

/**
 * Every backend this machine could have, without asking whether it is up: for
 * a caller about to list, whose failed listing already says so.
 */
export function containerRuntimeCandidates(
	options: ContainerRuntimeCandidateOptions = {},
): ContainerRuntimeAdapter[] {
	const env = options.env ?? process.env;
	const binary = options.binary ?? containerBinaryOverride(env);
	// `"auto"` owns no binary, as in `resolveContainerRuntimeBinary`.
	const owner =
		options.runtime ??
		containerRuntimeOverride(env) ??
		DEFAULT_CONTAINER_RUNTIME;
	const binaryFor = (name: ContainerRuntimeName) =>
		owner === name ? binary : undefined;

	return [
		getContainerRuntimeAdapter("docker", { binary: binaryFor("docker") }),
		getContainerRuntimeAdapter("apple", { binary: binaryFor("apple") }),
	];
}

/** Rebuild the adapter a finished environment resolved, its `docker.binary` included. */
export function containerRuntimeForEnv(env: {
	containerRuntime: ContainerRuntimeName;
	containerRuntimeBinary?: string;
}): ContainerRuntimeAdapter {
	return getContainerRuntimeAdapter(env.containerRuntime, {
		binary: env.containerRuntimeBinary,
	});
}
