import { pick } from "hanzio";
import {
	buncargoContainersOn,
	type ContainerRuntimeAdapter,
} from "../container-runtime";
import {
	explainContainerLoss,
	readRemovals,
	recordEvents,
	removalActor,
} from "../core/removal-log";
import { formatWarn } from "../core/style";
import type { ResolvedService } from "../types";
import { composeServicesOf } from "./stacks";

interface TeardownTarget {
	projectName: string;
	root: string;
	runtime: Pick<ContainerRuntimeAdapter, "name" | "containers">;
}

interface LossTarget extends TeardownTarget {
	services: Readonly<Record<string, ResolvedService>>;
	selectedServiceKeys: readonly string[];
}

/**
 * Why this run's containers are gone, or `undefined` while they are all there
 * or the runtime cannot say. Lists the runtime's containers, so for failure
 * paths only. `since` is when the run claimed them: no earlier removal is blamed.
 */
export async function explainMissingContainers(
	target: LossTarget,
	since: number,
): Promise<string | undefined> {
	const compose = composeServicesOf(
		pick(target.services, target.selectedServiceKeys),
	);
	const expected = Object.values(compose).map((service) => service.serviceName);
	if (expected.length === 0) return undefined;

	let present: Set<string>;
	try {
		const containers = await buncargoContainersOn(target.runtime);
		present = new Set(
			containers
				.filter((container) => container.project === target.projectName)
				.map((container) => container.service),
		);
	} catch {
		// A runtime that does not answer says nothing about what it holds.
		return undefined;
	}

	if (expected.every((name) => present.has(name))) return undefined;

	return explainContainerLoss({
		projectName: target.projectName,
		root: target.root,
		runtime: target.runtime.name,
		since,
		now: Date.now(),
		records: readRemovals(),
	});
}

/** Record an explicit teardown (`stop()`, `dev --down`, `ci`'s own). */
export function recordTeardown(
	target: TeardownTarget,
	input: { sessionId: string; runtimes: string[]; removeVolumes: boolean },
): Promise<void> {
	const at = new Date().toISOString();
	const by = removalActor();
	return recordEvents(
		input.runtimes.map((runtime) => ({
			kind: "containers" as const,
			at,
			projectName: target.projectName,
			root: target.root,
			runtime,
			reason: input.removeVolumes ? "stopped, volumes included" : "stopped",
			owner: { sessionId: input.sessionId, pid: process.pid },
			by,
		})),
	);
}

/**
 * Run `work`, and when it fails while its containers are gone, print who
 * removed them. The error is rethrown untouched, for callers that match on it.
 */
export async function withLossNotice<T>(
	explain: () => Promise<string | undefined>,
	work: () => Promise<T>,
): Promise<T> {
	try {
		return await work();
	} catch (error) {
		const loss = isAbort(error) ? undefined : await explain();
		if (loss) console.warn(formatWarn(loss));
		throw error;
	}
}

function isAbort(error: unknown): boolean {
	return error instanceof Error && error.name === "AbortError";
}
