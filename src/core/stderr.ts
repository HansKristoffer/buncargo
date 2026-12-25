import { writeSync } from "node:fs";

/**
 * Write to fd 2 past Bun's buffer, which holds stderr when it is no TTY: the
 * hosts daemon never exits to flush its log, and `process.exit` can drop the
 * last lines a command printed.
 */
export function writeStderrSync(message: string): void {
	try {
		writeSync(2, `${message}\n`);
	} catch {
		console.error(message);
	}
}
