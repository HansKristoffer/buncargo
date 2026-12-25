import { getErrorMessage } from "hanzio";
import {
	type CheckoutStacks,
	type PortContainerOwner,
	staleStackProject,
} from "../core/process";
import { recordEvents, removalActor } from "../core/removal-log";
import { readLiveRuns } from "../core/run-registry";
import { formatStep, formatWarn } from "../core/style";
import type { BuncargoContainer } from "../types";
import {
	buncargoContainersOn,
	containerPortOwners,
	isRuntimeUp,
} from "./containers";
import { withProjectLifecycleLock } from "./project-lock";
import { containerRuntimeCandidates } from "./resolve";
import type { ContainerRuntimeAdapter } from "./types";

/** A stack this checkout left under a project name it no longer runs under. */
export interface StaleStack {
	projectName: string;
	/** The ports this run wants that it publishes. */
	ports: number[];
}

/**
 * The stale stacks of `checkout` that hold a port this run wants.
 *
 * A stale stack that holds none is left for the sweep or `prune`: nothing
 * about this start needs it gone.
 */
export function findStaleStacks(
	owners: ReadonlyMap<number, PortContainerOwner>,
	checkout: CheckoutStacks,
	wantedPorts: ReadonlySet<number>,
): StaleStack[] {
	const stacks = new Map<string, StaleStack>();

	for (const [port, owner] of owners) {
		if (!wantedPorts.has(port)) continue;

		const projectName = staleStackProject(owner, checkout);
		if (!projectName) continue;

		const stack = stacks.get(projectName) ?? { projectName, ports: [] };
		stack.ports.push(port);
		stacks.set(projectName, stack);
	}

	return [...stacks.values()];
}

type StaleStackDecision = { remove: true } | { remove: false; reason: string };

/**
 * Whether a stale stack may be removed, decided under its lifecycle lock.
 * `down` acts on the project name alone, which checkouts can share
 * (`worktreeIsolation: false`), so every container must be this checkout's
 * and no checkout may have a live run under the name.
 */
export function decideStaleStack(input: {
	projectName: string;
	root: string;
	/** Every container of the project the runtime lists. */
	containers: readonly Pick<BuncargoContainer, "root">[];
	liveRuns: readonly { projectName: string; root: string; pid: number }[];
}): StaleStackDecision {
	const live = input.liveRuns.find(
		(run) => run.projectName === input.projectName,
	);
	if (live) {
		return {
			remove: false,
			reason: `a live run (pid ${live.pid}, ${live.root}) still uses it. Stop that run (\`buncargo stop --all --root ${live.root}\`), then start again`,
		};
	}

	const elsewhere = input.containers.find(
		(container) => container.root !== input.root,
	);
	if (elsewhere) {
		const where = elsewhere.root || "an unrecorded checkout";
		return {
			remove: false,
			reason: `it also has containers of ${where}, so it is not this checkout's alone`,
		};
	}

	return { remove: true };
}

/**
 * `dev --replace-stale` and `start({ replaceStaleStacks: true })`: remove the
 * stacks this checkout left under an old project name that hold the ports
 * this run wants, before those ports are allocated. Their volumes stay.
 *
 * @param wantedPorts The block this run would take: the lockfile's, or the
 * unprobed preview's when there is none.
 * @param runtimes The selected runtime first, then any other: a stack the
 * checkout left on the other backend still holds its ports.
 */
export async function replaceStaleStacks(
	checkout: CheckoutStacks,
	wantedPorts: readonly number[],
	runtimes: readonly ContainerRuntimeAdapter[],
	options: { signal?: AbortSignal; verbose?: boolean } = {},
): Promise<void> {
	const { signal, verbose = true } = options;
	const wanted = new Set(wantedPorts);

	const found = await Promise.all(
		runtimes.map(async (runtime) => {
			const owners = await containerPortOwners(runtime, signal);
			const stacks = findStaleStacks(owners, checkout, wanted);
			return { runtime, stacks };
		}),
	);
	signal?.throwIfAborted();

	for (const { runtime, stacks } of found) {
		for (const stack of stacks) {
			const removeUnderLock = async (): Promise<StaleStackDecision> => {
				const decision = decideStaleStack({
					projectName: stack.projectName,
					root: checkout.root,
					containers: (await buncargoContainersOn(runtime, signal)).filter(
						(container) => container.project === stack.projectName,
					),
					liveRuns: await readLiveRuns(),
				});
				if (!decision.remove) return decision;

				if (verbose) {
					console.log(
						formatStep(
							`♻️  Removing stale stack ${stack.projectName} of this checkout (holding ${stack.ports.join(", ")}); its volumes are kept`,
						),
					);
				}

				await runtime.down({
					root: checkout.root,
					projectName: stack.projectName,
					removeVolumes: false,
					verbose,
					signal,
				});

				return decision;
			};

			const decision = await withProjectLifecycleLock(
				stack.projectName,
				checkout.root,
				removeUnderLock,
				{ signal },
			).catch((error: unknown): StaleStackDecision => {
				const message = getErrorMessage(error);
				return {
					remove: false,
					reason: `it could not be checked or removed: ${message}`,
				};
			});

			if (!decision.remove) {
				if (verbose) {
					console.warn(
						formatWarn(
							`Stale stack ${stack.projectName} (holding ${stack.ports.join(", ")}) left alone: ${decision.reason}.`,
						),
					);
				}
				continue;
			}

			await recordEvents([
				{
					kind: "containers",
					at: new Date().toISOString(),
					projectName: stack.projectName,
					root: checkout.root,
					runtime: runtime.name,
					reason: "replaced as a stale stack of this checkout",
					by: removalActor(),
				},
			]);
		}
	}
}

/**
 * {@link replaceStaleStacks} on every runtime this machine could have. Only
 * the selected one is probed, to say when it could not be looked at.
 */
export async function replaceStaleStacksOn(
	selected: ContainerRuntimeAdapter,
	checkout: CheckoutStacks,
	wantedPorts: readonly number[],
	options: { signal?: AbortSignal; verbose?: boolean } = {},
): Promise<void> {
	if (!isRuntimeUp(selected)) {
		console.warn(
			formatWarn(
				`--replace-stale: ${selected.displayName} is not running, so no stale stack was looked for on it. If a port conflict names one once it is up, run again.`,
			),
		);
	}

	const others = containerRuntimeCandidates().filter(
		(candidate) => candidate.name !== selected.name,
	);
	await replaceStaleStacks(
		checkout,
		wantedPorts,
		[selected, ...others],
		options,
	);
}
