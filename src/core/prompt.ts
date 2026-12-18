import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import type { TaggedError } from "./errors";
import { isCI } from "./runtime-flags";
import { chownToInvokingUser, getStateDir, stateFilePath } from "./state-paths";

/**
 * Asking the developer something, and remembering a "no".
 *
 * Every prompt buncargo has follows the same three rules: it needs a TTY on
 * both ends, it must never fire in CI, and a permanent "no" is a marker file in
 * `~/.buncargo` rather than anything in the repo.
 *
 * A fourth rule cannot be written per prompt at all: **at most one first-run
 * prompt per run**. A fresh machine can hit both the named hosts setup and the
 * menu bar offer in the same `buncargo dev`, and two setup questions in front
 * of someone who typed `bun dev` is too many. {@link claimFirstRunPrompt} is
 * the token they compete for; whoever asks first wins and the other waits for
 * the next run.
 */

export function isInteractive(): boolean {
	return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

let firstRunPromptClaimed = false;

/**
 * May this run ask a first-run setup question?
 *
 * Not a check, a claim. The first caller gets `true` and every later caller in
 * the same process gets `false`, so the ordering in the dev flow decides which
 * prompt wins rather than a flag each prompt has to remember to pass on.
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
 * `lines` is the question body, printed verbatim; the trailing `  > ` prompt is
 * added here so every question looks the same. An answer matching no choice
 * falls back to the choice keyed `""` (bare Enter), which is why the safe
 * option is always the one keyed that way.
 *
 * Ctrl-C and Ctrl-D never pick the fallback: for the hosts offer that is the
 * setup, which asks for a password. Both reject with
 * {@link PromptInterruptedError} and raise SIGINT on the process: readline
 * holds the terminal in raw mode, so the keypress never becomes a signal by
 * itself. A command with no SIGINT listener dies of it as it would at any
 * other moment, and `dev`'s listener starts its teardown.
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

export interface DeclineMarker {
	has(): boolean;
	persist(): void;
	clear(): void;
}

/**
 * A "do not ask me again" file in `~/.buncargo`.
 *
 * The timestamp inside is for a human reading the directory; only the file's
 * existence is ever checked.
 */
export function declineMarker(filename: string): DeclineMarker {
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

/**
 * The gate every optional first-run offer shares.
 *
 * Kept separate from {@link askChoice} because the answer "we must not ask"
 * has to be distinguishable from "they said no": the caller usually reports
 * something different in each case.
 */
export function canPromptFirstRun(
	options: { marker?: DeclineMarker; env?: NodeJS.ProcessEnv } = {},
): boolean {
	const { marker, env = process.env } = options;

	if (isCI(env)) return false;
	if (!isInteractive()) return false;
	if (marker?.has()) return false;
	return true;
}
