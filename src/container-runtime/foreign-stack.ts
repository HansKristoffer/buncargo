import type { ContainerGroup } from "./inventory";
import type { ForeignStack, SweepResult } from "./sweep";

/*
 * A leaf of its own: the watchdog loop asks it, and `core/watchdog.ts`, which
 * every run loads, must not pull the sweep in with it.
 */

/** Names a stack: one project's containers, for one checkout. */
export interface StackId {
	projectName: string;
	root: string;
}

/** Never the project alone: several checkouts can run under one name. */
export function sameStack(a: StackId, b: StackId): boolean {
	return a.projectName === b.projectName && a.root === b.root;
}

/** The foreign stack a sweep reported for `group`, if it reported one. */
export function foreignStackOf(
	result: Pick<SweepResult, "foreign">,
	group: Pick<ContainerGroup, "projectName" | "root" | "runtime">,
): ForeignStack | undefined {
	return result.foreign.find(
		(stack) => sameStack(stack, group) && stack.runtime === group.runtime,
	);
}
