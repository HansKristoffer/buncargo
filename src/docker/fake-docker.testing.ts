import { afterEach } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "../core/test-env.testing";
import { BUNCARGO_LABELS } from "../docker-compose/interpolate";
import { DOCKER_LIST_ARGS } from "./containers";

/**
 * What the fake does for a command. A reply's key is the command's first
 * argument, then any later words it must contain in order (`"compose down"`,
 * `"volume rm"`); the matching key with the most words wins.
 */
export interface FakeDockerReply {
	stdout?: string;
	stderr?: string;
	exitCode?: number;
	/** Answer only after this long, as a slow or hung daemon does. */
	delayMs?: number;
	/** Exit 1 silently for this many matching runs first, then answer. */
	failFirst?: number;
}

/** One container line in the listing's format, for the fake's `ps` reply. */
export function dockerListLine(container: {
	id: string;
	name?: string;
	state?: string;
	status?: string;
	ports?: string;
	composeProject?: string;
	oneOff?: boolean;
	project?: string;
	root?: string;
	worktree?: string;
	service?: string;
	serviceHash?: string;
}): string {
	return [
		container.id,
		container.name ?? container.id,
		container.state ?? "running",
		container.status ?? "Up 1 minute",
		container.ports ?? "",
		container.composeProject ?? container.project ?? "",
		container.oneOff ? "True" : "False",
		container.project ?? "",
		container.root ?? "",
		container.worktree ?? "",
		container.service ?? "",
		container.serviceHash ?? "",
	].join("\t");
}

/**
 * A `docker` binary that answers from `replies` and records every argv it
 * was run with, for counting forks. A command with no reply exits 0 silently.
 * A `ps` without a more specific reply must be the listing's: its format is
 * checked, so a fake cannot drift from the parser. One for a single project
 * gets that project's lines, as from Docker.
 */
export function fakeDocker(replies: Record<string, FakeDockerReply> = {}) {
	const root = mkdtempSync(join(tmpdir(), "buncargo fake docker "));
	const log = join(root, "calls.jsonl");
	const repliesFile = join(root, "replies.json");
	const script = join(root, "fake.ts");
	const binary = join(root, "docker");
	const setReplies = (next: Record<string, FakeDockerReply>) =>
		writeFileSync(repliesFile, JSON.stringify(next));
	setReplies(replies);
	writeFileSync(
		script,
		`import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const hashes = Object.fromEntries(
	Object.entries(process.env).filter(([key]) => key.startsWith("BUNCARGO_SERVICE_HASH_")),
);
const replies = JSON.parse(readFileSync(${JSON.stringify(repliesFile)}, "utf8"));
const matches = (key) => {
	const [first, ...rest] = key.split(" ");
	let at = 1;
	for (const word of rest) if ((at = args.indexOf(word, at) + 1) === 0) return false;
	return first === args[0];
};
const key = Object.keys(replies)
	.filter(matches)
	.sort((a, b) => b.split(" ").length - a.split(" ").length)[0];
let earlier = [];
try {
	earlier = readFileSync(${JSON.stringify(log)}, "utf8").split("\\n").filter(Boolean).map((line) => JSON.parse(line));
} catch {}
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, hashes, key, pid: process.pid }) + "\\n");
const reply = (key && replies[key]) ?? {};
if (args[0] === "ps" && (key ?? "ps") === "ps") {
	const listArgs = ${JSON.stringify(DOCKER_LIST_ARGS)};
	const label = ${JSON.stringify(`label=${BUNCARGO_LABELS.project}=`)};
	const [filter, project = label] = args.slice(listArgs.length);
	const expected = filter ? [...listArgs, "--filter", project] : listArgs;
	if (JSON.stringify(args) !== JSON.stringify(expected) || !project.startsWith(label)) {
		console.error("fake docker: unexpected ps " + JSON.stringify(args));
		process.exit(64);
	}
	const isListed = (line) => line.split("\\t")[7] === project.slice(label.length);
	if (filter) reply.stdout = reply.stdout?.split("\\n").filter(isListed).join("\\n");
}
if (earlier.filter((record) => record.key === key).length < (reply.failFirst ?? 0)) process.exit(1);
if (reply.delayMs) await Bun.sleep(reply.delayMs);
if (reply.stdout) process.stdout.write(reply.stdout);
if (reply.stderr) process.stderr.write(reply.stderr);
process.exit(reply.exitCode ?? 0);
`,
	);
	const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
	writeFileSync(
		binary,
		`#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`,
	);
	chmodSync(binary, 0o700);
	const records = (): {
		args: string[];
		hashes: Record<string, string>;
		pid: number;
	}[] => {
		try {
			return readFileSync(log, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line));
		} catch {
			return [];
		}
	};
	return {
		root,
		binary,
		setReplies,
		/** Every argv the fake was run with, in order. */
		calls(): string[][] {
			return records().map((record) => record.args);
		},
		/** The pid of the last run of `command`, which throws if it never ran. */
		pidOf(command: string): number {
			const pid = records().findLast(
				(record) => record.args[0] === command,
			)?.pid;
			if (pid === undefined) throw new Error(`fake docker: no ${command} ran`);
			return pid;
		},
		/** The service hashes the last `compose up` was given, by env name. */
		upHashes(): Record<string, string> {
			return (
				records().findLast((record) => record.args.includes("up"))?.hashes ?? {}
			);
		},
		/** Forget the calls so far. */
		resetCalls() {
			writeFileSync(log, "");
		},
		remove() {
			removeTempDir(root);
		},
	};
}

/**
 * {@link fakeDocker} for the calling scope: every fake it makes is removed
 * after each test.
 */
export function useFakeDocker(): typeof fakeDocker {
	const fakes: ReturnType<typeof fakeDocker>[] = [];
	afterEach(() => {
		for (const fake of fakes.splice(0)) fake.remove();
	});
	return (replies) => {
		const fake = fakeDocker(replies);
		fakes.push(fake);
		return fake;
	};
}
