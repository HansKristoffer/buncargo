import type { AppMilestone } from "../../types";
import { stripTerminalOutput } from "./output-capture";

/** A step an app reached; `failed` when it is one that went wrong. */
export interface ReachedMilestone {
	text: string;
	failed?: true;
}

/** Longest unfinished line kept while waiting for its end. */
const MAX_PARTIAL_LINE = 16 * 1024;

/**
 * Picks an app's `milestones` out of its output as it streams: one scanner
 * per process. A milestone is reported for each complete line it matches, as
 * the line ends, so a step printed twice (a reload) is reported twice.
 */
export function createMilestoneScanner(milestones: readonly AppMilestone[]): {
	/** Feed raw output; returns each milestone it completed. */
	push(chunk: string): ReachedMilestone[];
} {
	let partial = "";

	return {
		push(chunk) {
			const lines = (partial + stripTerminalOutput(chunk)).split("\n");
			partial = (lines.pop() ?? "").slice(-MAX_PARTIAL_LINE);

			const reached: ReachedMilestone[] = [];
			for (const line of lines) {
				for (const milestone of milestones) {
					// A fresh copy: a `g` or `y` pattern keeps `lastIndex` between lines.
					const match = new RegExp(
						milestone.pattern.source,
						flagsOf(milestone),
					).exec(line);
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
