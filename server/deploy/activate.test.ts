import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSync } from "../../src/core/process/exec";

const units = mkdtempSync(join(tmpdir(), "relay-units-"));
afterAll(() => rmSync(units, { recursive: true, force: true }));

test("only the directory service receives the storage key", () => {
	const script = readFileSync(join(import.meta.dir, "activate.sh"), "utf8");
	const loop = /^for component in [\s\S]*?^done$/m.exec(script)?.[0] ?? "";
	const rendered = runSync(
		[
			"bash",
			"-euo",
			"pipefail",
			"-c",
			loop.replaceAll("/etc/systemd/system", units),
		],
		{ cwd: units },
	);
	expect(rendered).toMatchObject({ exitCode: 0, stderr: "" });

	const environmentFiles = (component: string) =>
		readFileSync(join(units, `buncargo-${component}.service`), "utf8").match(
			/^EnvironmentFile=.*$/gm,
		);
	expect(environmentFiles("directory")).toEqual([
		"EnvironmentFile=/etc/buncargo-connect/server.env",
	]);
	expect(environmentFiles("caddy")).toEqual([
		"EnvironmentFile=/etc/buncargo-connect/caddy.env",
	]);
	expect(environmentFiles("frps")).toBeNull();
});
