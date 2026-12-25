// Started under a pseudo-terminal by run-tui.test.ts: takes the screen, then
// dies the way the argument says, so the test can check what is left behind.
// `pager <path>` instead opens `l` on that pager. Signals and crashes end it
// through a run's own listeners, as they end `buncargo dev`.
import { writeSync } from "node:fs";
import { getErrorMessage } from "hanzio";
import { RunOutput } from "../../core/process/run-output";
import { onRunSignal } from "../../core/process/run-signals";
import { RunTui } from "./run-tui";

const [how, pager] = process.argv.slice(2);
if (pager) process.env.PAGER = pager;
const output = new RunOutput({ terminals: "pty" });
const tui = new RunTui({
	output,
	apps: ["api"],
	taskNames: new Set(),
	leftOut: new Set(),
	info: () => [],
	urlFor: () => undefined,
	actions: [],
	logPath: () => import.meta.path,
	quit: () => process.exit(0),
	stdin: process.stdin,
	stdout: process.stdout,
});
onRunSignal((signal) => {
	if (signal === "SIGTERM") process.exit(143);
	tui.stop();
	writeSync(1, "run interrupted\n");
	process.exit(130);
});
// After the TUI's own listeners: a TUI still up would capture the message.
const onCrash = (error: unknown) =>
	setTimeout(() => {
		console.error(`error: ${getErrorMessage(error)}`);
		process.exit(1);
	});
process.on("uncaughtException", onCrash);
process.on("unhandledRejection", onCrash);
// Before the TUI captures stdout: the test signals this pid, and only it.
writeSync(1, `pid:${process.pid}\n`);
tui.start();
output.line("api", "hello from api");
console.log("captured, not drawn over the frame");
setTimeout(() => {
	if (how === "throw") throw new Error("boom");
	if (how === "reject") void Promise.reject(new Error("rejected"));
	if (how === "exit") process.exit(1);
}, 300);
setInterval(() => {}, 1000);
