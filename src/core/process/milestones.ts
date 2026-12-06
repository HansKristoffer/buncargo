import type { AppMilestone } from "../../types";
import { createStrippedLineFeed } from "./output-capture";

/** A step an app reached; `failed` when it is one that went wrong. */
export interface ReachedMilestone {
	text: string;
	failed?: true;
}

/**
 * Picks an app's `milestones` out of its output as it streams: one scanner
 * per process. A milestone is reported for each complete line it matches, as
 * the line ends, so a step printed twice (a reload) is reported twice.
 */
export function createMilestoneScanner(milestones: readonly AppMilestone[]): {
	/** Feed raw output; returns each milestone it completed. */
	push(chunk: string): ReachedMilestone[];
} {
	const lines = createStrippedLineFeed({ endLineAtCarriageReturn: true });
	// Without `g` and `y`, which keep `lastIndex` from one line to the next;
	// compiled once per process rather than once per line.
	const patterns = milestones.map(
		(milestone) => new RegExp(milestone.pattern.source, flagsOf(milestone)),
	);

	return {
		push(chunk) {
			const reached: ReachedMilestone[] = [];
			for (const line of lines(chunk).split("\n").slice(0, -1)) {
				for (const [index, milestone] of milestones.entries()) {
					const match = patterns[index]?.exec(line);
					if (!match) continue;
					const text =
						typeof milestone.text === "string"
							? milestone.text
							: milestone.text(match);
					if (text) {
						reached.push(milestone.failed ? { text, failed: true } : { text });
					}
				}
			}
			return reached;
		},
	};
}

function flagsOf(milestone: AppMilestone): string {
	return milestone.pattern.flags.replace(/[gy]/g, "");
}
