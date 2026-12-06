import { expect, it } from "bun:test";
import { join } from "node:path";
import { fakeBinary, useEnv, useTempDirs } from "../../core/test-env.testing";
import { copyToClipboard } from "./clipboard";

const tool = process.platform === "darwin" ? "pbcopy" : "wl-copy";
const tempDir = useTempDirs();
useEnv({ SSH_CONNECTION: undefined, PATH: process.env.PATH });
let dir = "";

/** A clipboard tool on PATH that runs `script`. */
function fakeTool(script: string) {
	dir = tempDir("buncargo-clipboard-");
	fakeBinary(dir, tool, `${script}\n`);
	process.env.PATH = `${dir}:${process.env.PATH}`;
}

it("copies through the tool found on the current PATH", () => {
	fakeTool(`cat > "$(dirname "$0")/copied"`);
	const sequences: string[] = [];
	expect(copyToClipboard("hello", (s) => sequences.push(s))).toBe("clipboard");
	expect(Bun.file(join(dir, "copied")).size).toBe(5);
	expect(sequences).toEqual([]);
});

it("falls back to the terminal when the tool hangs", () => {
	fakeTool("exec sleep 30");
	const sequences: string[] = [];
	const started = performance.now();
	expect(copyToClipboard("hello", (s) => sequences.push(s))).toBe("terminal");
	expect(performance.now() - started).toBeLessThan(5000);
	expect(sequences).toEqual([
		`\u001b]52;c;${Buffer.from("hello").toString("base64")}\u0007`,
	]);
});
