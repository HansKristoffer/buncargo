import { findMonorepoRoot } from "../../core/ports";
import { findRunsByRoot, isAppDown } from "../../core/run-registry";
import { cliName } from "../../core/runtime-flags";
import { defineCommand, RUN_FLAGS } from "../command-spec";
import { argumentsError, CliError } from "../errors";
import * as log from "../log";
import { awaitSendReply, requestSend } from "../restart-requests";

/** Numbered as `stop`'s. */
export const SEND_EXIT = { ok: 0, notFound: 2, refused: 3 } as const;

const REPLY_TIMEOUT_MS = 5_000;

/**
 * Waits for the run's answer: keys that reached no app are a failure the
 * caller has to see, not a warning in a run it is not watching.
 */
async function sendKeys(input: {
	root: string;
	session: string | undefined;
	name: string;
	words: readonly string[];
	enter: boolean;
}): Promise<number> {
	const { root, session, name, words, enter } = input;
	if (words.length === 0 && !enter) {
		throw argumentsError(["Give the keys to send."], "send");
	}

	const bin = cliName();
	const run = (await findRunsByRoot(root)).find(
		(entry) =>
			(!session || entry.sessionId === session) &&
			entry.apps.some((app) => app.name === name && app.pid !== undefined),
	);
	if (!run) {
		log.error(`No run of ${root} started "${name}".`);
		log.hint(`\`${bin} runs\` shows what is active.`);
		return SEND_EXIT.notFound;
	}

	const status = run.apps.find((app) => app.name === name)?.status;
	if (isAppDown(status)) {
		log.error(`Cannot send to ${name}: it is not running (${status}).`);
		log.hint(`Start it again: ${bin} restart ${name}`);
		return SEND_EXIT.refused;
	}

	const text = `${words.join(" ")}${enter ? "\r" : ""}`;
	const id = requestSend(run.root, run.sessionId, name, text);
	const reply = await awaitSendReply(
		run.root,
		run.sessionId,
		id,
		REPLY_TIMEOUT_MS,
	);

	if (!reply) {
		const waitedSeconds = Math.round(REPLY_TIMEOUT_MS / 1000);
		throw new CliError(
			`The run (pid ${run.pid}) did not answer within ${waitedSeconds}s; the keys may still arrive.`,
			[`Check what ${name} did: ${bin} logs ${name} -f`],
		);
	}

	if (!reply.delivered) {
		log.error(`Cannot send to ${name}: ${reply.reason}.`);
		return SEND_EXIT.refused;
	}
	log.success(`Sent to ${name}. Its output: ${bin} logs ${name} -f`);
	return SEND_EXIT.ok;
}

export const sendCommand = defineCommand({
	spec: {
		name: "send",
		summary: "Type into an app that has a terminal (e.g. Expo's i)",
		flags: {
			enter: { kind: "boolean", description: "Press Enter after the text" },
			...RUN_FLAGS,
		},
		args: [
			{ name: "<app>", description: "An app of the run", required: true },
			{
				name: "<keys>",
				description: "The text to type, words joined by spaces",
				variadic: true,
			},
		],
		examples: [
			{
				command: "bunx buncargo send expoApp i",
				description: "Press i in Expo: open the iOS simulator",
			},
			{
				command: "bunx buncargo send api rs --enter",
				description: "Type a line into an app's prompt",
			},
		],
	},
	exits: {
		[SEND_EXIT.ok]: "typed",
		1: "the run did not answer, or bad arguments",
		[SEND_EXIT.notFound]: "no run of this checkout started the app",
		[SEND_EXIT.refused]:
			"the app cannot take keys (no terminal of its own, or not running)",
	},
	run: ({ values, positionals: [name, ...words] }) =>
		sendKeys({
			root: values.root ?? findMonorepoRoot(),
			session: values.run,
			name,
			words,
			enter: values.enter,
		}),
});
