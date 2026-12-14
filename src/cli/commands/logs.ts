import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { promiseTimeout } from "hanzio";
import { findMonorepoRoot } from "../../core/ports";
import {
	isSessionLogDir,
	type LogCursor,
	listRunLogDirs,
	readLogLines,
} from "../../core/process/app-logs";
import {
	createErrorFilter,
	errorContextStart,
} from "../../core/process/run-output";
import { findRunsByRoot, type RunEntry } from "../../core/run-registry";
import { cliName } from "../../core/runtime-flags";
import { colorizeName } from "../../core/style";
import {
	BASE_EXITS,
	defineCommand,
	positiveIntegerValidator,
} from "../command-spec";
import { parseSinceDuration } from "../duration";
import { argumentsError, CliError, toCliError } from "../errors";
import type { LogsErrorJson, LogsJson } from "../json-documents";
import * as log from "../log";

const FOLLOW_POLL_MS = 300;

/** How often `-f` asks the registry whether the run is still going. */
const RUN_CHECK_MS = 1_000;

interface LogLine {
	app: string;
	time: string;
	text: string;
}

/**
 * `buncargo logs`: app output from `.buncargo/logs`, for the current run or
 * the last one. What agents read, and what is left once the terminal scrolled.
 */
async function readLogs(input: {
	root: string;
	app: string | undefined;
	sessionId: string | undefined;
	since: string | undefined;
	tail: number | undefined;
	errorsOnly: boolean;
	follow: boolean;
	json: boolean;
}): Promise<number> {
	const { root, app, sessionId, since, tail, errorsOnly } = input;
	const runs =
		app !== undefined && sessionId === undefined
			? await findRunsByRoot(root).catch((): RunEntry[] => [])
			: [];
	const dir = pickRunLogDir(listRunLogDirs(root), runs, { app, sessionId });

	if (!dir) {
		const bin = cliName();
		const none = sessionId
			? `No logs of run ${sessionId} in ${root}: \`${bin} runs\` lists the live runs.`
			: `No logs yet for ${root}: start \`${bin} dev\`.`;
		throw new CliError(none);
	}

	const apps = readdirApps(dir);
	if (app !== undefined && !apps.includes(app)) {
		throw new CliError(`No log for "${app}" in ${dir}.`, [
			`Available: ${apps.join(", ") || "(none)"}`,
		]);
	}

	const selected = app === undefined ? apps : [app];
	const after =
		since === undefined
			? undefined
			: new Date(Date.now() - (parseSinceDuration(since) ?? 0)).toISOString();

	// One filter per app: an error's structured block follows it in its own
	// file, and the apps' lines are merged only after.
	const errorFilters = new Map<string, (text: string) => boolean>();

	const print = (line: LogLine) => {
		const time = line.time.slice(11, 19);
		console.log(
			app === undefined
				? `${time} ${colorizeName(line.app)} ${line.text}`
				: `${time} ${line.text}`,
		);
	};

	const cursors = new Map<string, LogCursor>();
	const context = errorsOnly
		? {
				start: errorContextStart,
				createFilter: createErrorFilter,
				follow: input.follow,
			}
		: undefined;
	const read = (
		name: string,
		emit: (line: LogLine) => void,
		limit?: number,
		earliest = after,
	) => {
		const file = join(dir, `${name}.log`);
		const next = readLogLines(file, cursors.get(name), {
			tailLines: limit,
			since: earliest,
			context,
		});
		cursors.set(name, next.cursor);
		let isError = errorFilters.get(name);
		if (errorsOnly && !isError) {
			isError = createErrorFilter();
			errorFilters.set(name, isError);
		}
		for (const row of next.lines) {
			// Earlier rows can open a block that continues past the cutoff.
			if (isError && !isError(row.text)) continue;
			if (after !== undefined && row.time < after) continue;
			emit({ app: name, ...row });
		}
	};

	const lines: LogLine[] = [];
	const collect = (line: LogLine) => lines.push(line);
	const byTime = (a: LogLine, b: LogLine) => a.time.localeCompare(b.time);
	let oldest: string | undefined;
	for (const name of selected) {
		// Sparse errors can fill a tail across apps even when no one file
		// has enough. Sort early only when we can discard at least half.
		// The next app wins ties, so it must still read the oldest time.
		const trimMergedTail =
			errorsOnly && tail !== undefined && lines.length >= 2 * tail;
		if (trimMergedTail) {
			lines.sort(byTime);
			lines.splice(0, lines.length - tail);
			oldest = lines[0].time;
		}
		read(name, collect, tail, oldest);
	}
	lines.sort(byTime);
	const printable = tail !== undefined ? lines.slice(-tail) : lines;
	if (input.json) {
		const document = {
			version: 1,
			root,
			dir,
			app: app ?? null,
			lines: printable,
		} satisfies LogsJson;
		log.line(JSON.stringify(document, null, 2));
		return 0;
	}
	for (const line of printable) print(line);

	if (!input.follow) return 0;

	let checkedAt = Date.now();
	for (;;) {
		await promiseTimeout(FOLLOW_POLL_MS);

		// Ends with the run, its last lines printed: read once more first.
		const due = Date.now() - checkedAt >= RUN_CHECK_MS;
		const ended = due && !(await runIsLive(root, dir));
		if (due) checkedAt = Date.now();

		for (const name of app === undefined ? readdirApps(dir) : selected) {
			try {
				read(name, print);
			} catch (error) {
				// The file rotated after the listing. Retry on the next tick.
				if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
				throw error;
			}
		}

		if (ended) return 0;
	}
}

async function runIsLive(root: string, dir: string): Promise<boolean> {
	const runs = await findRunsByRoot(root).catch((): RunEntry[] => []);
	return runs.some((run) => isSessionLogDir(dir, run.sessionId));
}

/**
 * The run directory to read, from `dirs` (oldest first) and the checkout's
 * live `runs`: the asked session's newest, else the newest live run that runs
 * `app`, else the newest directory with a log for `app`, else the newest. Two
 * runs in one checkout (`dev --apps=api`, then `dev --apps=web`) each write
 * their own directory, and the newest is not the one `api` is in.
 */
function pickRunLogDir(
	dirs: readonly string[],
	runs: readonly RunEntry[],
	want: { app: string | undefined; sessionId: string | undefined },
): string | undefined {
	const newestOf = (sessionId: string) =>
		dirs.findLast((dir) => isSessionLogDir(dir, sessionId));

	if (want.sessionId !== undefined) return newestOf(want.sessionId);

	const { app } = want;
	if (app === undefined) return dirs.at(-1);

	const running = runs
		.filter((run) => run.apps.some((entry) => entry.name === app))
		.sort((a, b) => a.startedAt.localeCompare(b.startedAt))
		.flatMap((run) => newestOf(run.sessionId) ?? []);
	return (
		running.at(-1) ??
		dirs.findLast((dir) => existsSync(join(dir, `${app}.log`))) ??
		dirs.at(-1)
	);
}

function readdirApps(dir: string): string[] {
	return readdirSync(dir)
		.filter((name) => name.endsWith(".log"))
		.map((name) => basename(name, ".log"));
}

export const logsCommand = defineCommand({
	spec: {
		name: "logs",
		summary: "Read app output from the current or last run",
		flags: {
			follow: {
				kind: "boolean",
				short: "f",
				description: "Keep printing new lines until the run ends",
			},
			since: {
				kind: "string",
				value: "<5m>",
				description: "Only lines newer than this (s, m, h)",
				validate: (value: string) =>
					parseSinceDuration(value) === undefined
						? `--since expects a duration like 30s, 5m or 2h, got "${value}".`
						: undefined,
			},
			errors: {
				kind: "boolean",
				description: "Only lines that read as errors",
			},
			tail: {
				kind: "string",
				short: "n",
				value: "<N>",
				description: "Only the last N matching lines",
				validate: positiveIntegerValidator("--tail"),
			},
			json: {
				kind: "boolean",
				description: "One JSON document on stdout",
			},
			root: {
				kind: "string",
				value: "<path>",
				description: "Checkout whose logs to read (default: this one)",
			},
			run: {
				kind: "string",
				value: "<sessionId>",
				description:
					"The run whose logs to read (default: the live run of <app>, else the newest)",
			},
		},
		args: [
			{ name: "<app>", description: "One app's output (default: every app)" },
		],
		examples: [
			{ command: "buncargo logs", description: "Every app, interleaved" },
			{
				command: "buncargo logs shopify --errors",
				description: "What went wrong in one app",
			},
			{
				command: "buncargo logs api --tail=50",
				description: "Last 50 lines of one app",
			},
			{
				command: "buncargo logs api -f --since=5m",
				description: "Tail one app",
			},
			{
				command: "buncargo logs --run=<sessionId>",
				description: "One run's apps, by the id `buncargo runs` prints",
			},
		],
	},
	exits: BASE_EXITS,
	json: "LogsJson | LogsErrorJson (--json)",
	run: async ({ values, positionals: [app] }) => {
		const emitJsonError = (error: unknown): number => {
			const cliError = toCliError(error);
			const document: LogsErrorJson = {
				version: 1,
				ok: false,
				error: cliError.message,
				...(cliError.hints.length > 0 ? { hints: cliError.hints } : {}),
				exitCode: 1,
			};
			log.line(JSON.stringify(document, null, 2));
			return 1;
		};

		if (values.json && values.follow) {
			const err = argumentsError(
				["--json and --follow do not go together"],
				"logs",
			);
			return emitJsonError(err);
		}
		try {
			return await readLogs({
				root: values.root ?? findMonorepoRoot(),
				app,
				sessionId: values.run,
				since: values.since,
				tail:
					values.tail !== undefined
						? Number.parseInt(values.tail, 10)
						: undefined,
				errorsOnly: values.errors,
				follow: values.follow,
				json: values.json,
			});
		} catch (error) {
			if (values.json) return emitJsonError(error);
			throw error;
		}
	},
});
