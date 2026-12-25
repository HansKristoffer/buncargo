import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import type { TaggedError } from "./errors";
import { chownToInvokingUser, getStateDir, stateFilePath } from "./state-paths";

/**
 * Asking the developer something, and remembering a "no". A prompt needs a TTY
 * on both ends, never fires in CI, and keeps a permanent "no" as a marker file
 * in `~/.buncargo`.
 */

export function isInteractive(): boolean {
	return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

let firstRunPromptClaimed = false;

/**
 * Claim this run's one first-run setup question: true for the first caller
 * only, so the order in the dev flow decides which prompt wins.
 */
export function claimFirstRunPrompt(): boolean {
	if (firstRunPromptClaimed) return false;
	firstRunPromptClaimed = true;
	return true;
}

/** Test seam: forget that a prompt was claimed. */
export function resetFirstRunPrompt(): void {
	firstRunPromptClaimed = false;
}

export interface PromptChoice<T> {
	/** Typed answer that selects this, lowercased. Empty string is bare Enter. */
	readonly key: string;
	readonly value: T;
}

/** Ctrl-C or Ctrl-D at a prompt: the question has no answer. */
export class PromptInterruptedError extends Error implements TaggedError {
	readonly _tag = "PromptInterrupted";
	readonly cancelled = true as const;

	constructor() {
		super("Interrupted.");
		this.name = "PromptInterruptedError";
	}
}

/**
 * Ask a question and map the answer through `choices`.
 *
 * `lines` is the question body, printed verbatim. An answer matching no choice
 * gives `fallback`, as does a bare Enter unless a choice is keyed `""`.
 *
 * Ctrl-C and Ctrl-D never pick the fallback: for the hosts offer that is the
 * setup, which asks for a password. Both reject and raise SIGINT on the process
 * themselves, because readline's raw mode keeps the keypress from becoming a signal.
 */
export async function askChoice<T>(
	lines: string[],
	choices: readonly PromptChoice<T>[],
	fallback: T,
): Promise<T> {
	// Loaded on use: most commands never ask.
	const { createInterface } = await import("node:readline");
	const rl = createInterface({ input: process.stdin, output: process.stdout });

	const answer = await new Promise<string>((resolve, reject) => {
		let settled = false;
		const interrupt = () => {
			if (settled) return;
			settled = true;
			rl.close();
			// Off the `  > ` line, so whatever reports the exit starts clean.
			process.stdout.write("\n");
			reject(new PromptInterruptedError());
			process.kill(process.pid, "SIGINT");
		};

		rl.on("SIGINT", interrupt);
		rl.on("close", interrupt);
		rl.question(["", ...lines, "  > "].join("\n"), (line) => {
			settled = true;
			rl.close();
			resolve(line);
		});
	});

	const normalized = answer.trim().toLowerCase();
	const match = choices.find((choice) => choice.key === normalized);
	return match ? match.value : fallback;
}

/** Yes/no where a bare Enter means no. Used where "yes" stops someone's work. */
export async function askConfirm(lines: string[]): Promise<boolean> {
	return askChoice(
		lines,
		[
			{ key: "y", value: true },
			{ key: "yes", value: true },
		],
		false,
	);
}

/**
 * A yes/no question in the shape every one of buncargo's has: the question,
 * then what `y` and a bare Enter each do. Enter means no.
 */
export function confirm(prompt: {
	question: string;
	yes: string;
	no: string;
}): Promise<boolean> {
	const answers = `  y to ${prompt.yes}  ·  Enter to ${prompt.no}`;
	return askConfirm([`  ${prompt.question}`, "", answers]);
}

/** A "do not ask me again" file in `~/.buncargo`; only its existence is checked. */
export function declineMarker(filename: string) {
	return {
		has(): boolean {
			return existsSync(stateFilePath(filename));
		},
		persist(): void {
			mkdirSync(getStateDir(), { recursive: true });
			const path = stateFilePath(filename);
			writeFileSync(path, `${new Date().toISOString()}\n`);
			chownToInvokingUser(path);
		},
		clear(): void {
			try {
				unlinkSync(stateFilePath(filename));
			} catch {
				// Never existed, which is the state the caller wanted.
			}
		},
	};
}
