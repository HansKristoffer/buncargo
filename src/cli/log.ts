import { AsyncLocalStorage } from "node:async_hooks";
import { writeSync } from "node:fs";
import { pc } from "../core/colors";
import { formatDone, formatFail, formatStep, formatWarn } from "../core/style";

/**
 * CLI status output: the one place for prefixes and stream choice, so command
 * handlers do not hand-write emoji. The environment banner lives in
 * `src/environment/logging.ts`.
 */

const jsonOutput = new AsyncLocalStorage<boolean>();

/**
 * Route progress lines (`info`, `done`, `success`) to stderr while a `--json`
 * command runs so stdout stays pure JSON, isolated per async context.
 */
export async function withJsonOutput<T>(
	enabled: boolean,
	work: () => Promise<T> | T,
): Promise<T> {
	if (!enabled) return await work();
	return await jsonOutput.run(true, work);
}

function writeStatus(message: string): void {
	if (jsonOutput.getStore() === true) console.error(message);
	else console.log(message);
}

/** Plain line with no prefix, for report bodies and key/value listings. */
export function line(message = ""): void {
	console.log(message);
}

export function info(message: string): void {
	writeStatus(formatStep(message));
}

export function success(message: string): void {
	writeStatus(`  ${pc.green("✅")} ${message}`);
}

/** Completed step, one notch quieter than {@link success}. */
export function done(message: string): void {
	writeStatus(formatDone(message));
}

export function warn(message: string): void {
	console.warn(formatWarn(message));
}

export function error(message: string): void {
	console.error(formatFail(message));
}

/** Indented continuation under an {@link error} or {@link warn}. */
export function hint(message: string): void {
	console.error(`   ${pc.dim(message)}`);
}

/**
 * Write to fd 2 past Bun's stderr buffer. Bun buffers stderr when it is not a
 * TTY and `process.exit` discards the buffer, so a `console.error` right before
 * exiting is lost in CI logs, `2> file`, and the launchd/systemd service log.
 */
function writeStderrSync(message: string): void {
	try {
		writeSync(2, `${message}\n`);
	} catch {
		console.error(message);
	}
}

/**
 * An {@link error} with its {@link hint}s, written past Bun's buffer: for the
 * last thing a process prints before it exits.
 */
export function errorNow(message: string, hints: readonly string[]): void {
	writeStderrSync(formatFail(message));
	for (const item of hints) {
		writeStderrSync(`   ${pc.dim(item)}`);
	}
}

/** Report a message and exit; nothing is torn down. */
export function fail(message: string, hints: string[] = []): never {
	errorNow(message, hints);
	process.exit(1);
}
