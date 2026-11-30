import { afterEach, describe, expect, it } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	detectNodeVersion,
	knownNodeVersion,
	listNodeInstalls,
	nodeInstallCommand,
	parseNodeRequest,
	parseNodeVersionOutput,
	readNodePin,
	rememberNodeVersion,
	resolveProjectNode,
	satisfiesNodeRequest,
} from "./node-installs";
import { removeTempDir } from "./test-env.testing";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) removeTempDir(dir);
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `buncargo-${prefix}-`));
	dirs.push(dir);
	return dir;
}

/** A fake install: `<binDir>/node`, which the lookup only checks exists. */
function install(binDir: string): void {
	mkdirSync(binDir, { recursive: true });
	writeFileSync(join(binDir, "node"), "#!/bin/sh\n", { mode: 0o755 });
}

/** A checkout whose pin file holds `spec`. */
function checkout(spec: string, file = ".nvmrc"): string {
	const root = tempDir("checkout");
	writeFileSync(join(root, file), `${spec}\n`);
	return root;
}

describe("Node version pinning", () => {
	it("reads the first pin as written, .nvmrc before .node-version", () => {
		expect(parseNodeVersionOutput("v22.14.0\n")).toBe("22.14.0");
		expect(readNodePin(checkout("# comment\nv22"))).toEqual({
			spec: "v22",
			source: ".nvmrc",
		});
		expect(readNodePin(checkout("22.21", ".node-version"))).toEqual({
			spec: "22.21",
			source: ".node-version",
		});
	});

	// Doctor's own pin reader skipped `lts/*`, so a checkout pinned to it was
	// never checked without `node: "project"`.
	it("keeps an lts/* .nvmrc rather than falling through to .node-version", () => {
		const root = checkout("lts/*");
		writeFileSync(join(root, ".node-version"), "21\n");
		expect(readNodePin(root)).toEqual({ spec: "lts/*", source: ".nvmrc" });
	});
});

describe("detectNodeVersion", () => {
	it("asks each node binary once per process", async () => {
		const bin = tempDir("node-bin");
		const counter = join(bin, "asked");
		writeFileSync(
			join(bin, "node"),
			`#!/bin/sh\necho x >> ${counter}\necho v22.14.0\n`,
			{ mode: 0o755 },
		);
		const env = { PATH: bin };
		const [first, second] = await Promise.all([
			detectNodeVersion(env),
			detectNodeVersion(env),
		]);
		expect(first).toBe("22.14.0");
		expect(second).toBe("22.14.0");
		expect(await detectNodeVersion(env)).toBe("22.14.0");
		expect(readFileSync(counter, "utf8")).toBe("x\n");
	});

	it("is undefined without a node on PATH", async () => {
		expect(await detectNodeVersion({ PATH: tempDir("empty") })).toBeUndefined();
	});
});

describe("knownNodeVersion", () => {
	// A guarded app's `NODE_OPTIONS` gets a flag only a Node that takes it
	// survives: a shim's answer at the root may not be the app's Node.
	it("trusts a version only for Node itself, never for a script or another program's shim", async () => {
		const script = tempDir("shim-bin");
		writeFileSync(join(script, "node"), "#!/bin/sh\necho v22.14.0\n", {
			mode: 0o755,
		});
		expect(await detectNodeVersion({ PATH: script })).toBe("22.14.0");
		expect(knownNodeVersion({ PATH: script })).toBeUndefined();

		const real = tempDir("real-bin");
		writeFileSync(join(real, "node"), "\x7fELF", { mode: 0o755 });
		expect(knownNodeVersion({ PATH: real })).toBeUndefined();
		rememberNodeVersion(join(real, "node"), "22.23.5");
		expect(knownNodeVersion({ PATH: real })).toBe("22.23.5");

		// Volta and mise link `node` to their own binary.
		const linked = tempDir("linked-bin");
		writeFileSync(join(linked, "volta-shim"), "\x7fELF", { mode: 0o755 });
		symlinkSync(join(linked, "volta-shim"), join(linked, "node"));
		rememberNodeVersion(join(linked, "node"), "22.23.5");
		expect(knownNodeVersion({ PATH: linked })).toBeUndefined();
	});
});

describe("parseNodeRequest", () => {
	it("reads versions, LTS aliases and the newest", () => {
		expect(parseNodeRequest("v22")).toEqual({ kind: "version", parts: [22] });
		expect(parseNodeRequest("22.21")).toEqual({
			kind: "version",
			parts: [22, 21],
		});
		expect(parseNodeRequest("lts/*")).toEqual({ kind: "lts" });
		expect(parseNodeRequest("lts/jod")).toEqual({ kind: "lts", major: 22 });
		expect(parseNodeRequest("node")).toEqual({ kind: "latest" });
		expect(parseNodeRequest(">=22")).toBeUndefined();
		expect(parseNodeRequest("lts/unknown")).toBeUndefined();
		expect(parseNodeRequest("system")).toBeUndefined();
	});

	it("matches a version by its leading parts, and LTS by an even major", () => {
		const v22 = { kind: "version", parts: [22] } as const;
		expect(satisfiesNodeRequest("22.23.5", v22)).toBe(true);
		expect(satisfiesNodeRequest("24.17.0", v22)).toBe(false);
		expect(
			satisfiesNodeRequest("22.20.9", { kind: "version", parts: [22, 21] }),
		).toBe(false);
		expect(satisfiesNodeRequest("23.1.0", { kind: "lts" })).toBe(false);
		expect(satisfiesNodeRequest("24.1.0", { kind: "lts" })).toBe(true);
	});
});

describe("resolveProjectNode", () => {
	it("picks the newest matching install across the managers", () => {
		const home = tempDir("home");
		install(join(home, ".nvm/versions/node/v22.23.5/bin"));
		install(join(home, ".nvm/versions/node/v24.17.0/bin"));
		install(
			join(home, ".local/share/fnm/node-versions/v22.12.0/installation/bin"),
		);
		install(join(home, ".volta/tools/image/node/22.30.1/bin"));
		// mise keeps an alias beside the full version; only the version counts.
		install(join(home, ".local/share/mise/installs/node/22/bin"));
		install(join(home, ".asdf/installs/nodejs/20.18.0/bin"));

		const resolved = resolveProjectNode(
			checkout("v22"),
			{ HOME: home },
			"linux",
		);

		expect(resolved.install).toEqual({
			version: "22.30.1",
			binDir: join(home, ".volta/tools/image/node/22.30.1/bin"),
			manager: "volta",
		});
		expect(resolved.pin).toEqual({ spec: "v22", source: ".nvmrc" });
		expect(resolved.problem).toBeUndefined();
	});

	it("reads each manager's directory override, and fnm's macOS home", () => {
		const home = tempDir("home");
		const nvmDir = tempDir("nvm");
		install(join(nvmDir, "versions/node/v22.1.0/bin"));
		install(
			join(
				home,
				"Library/Application Support/fnm/node-versions/v22.2.0/installation/bin",
			),
		);
		const root = checkout("22", ".node-version");

		expect(
			resolveProjectNode(root, { HOME: home, NVM_DIR: nvmDir }, "linux").install
				?.version,
		).toBe("22.1.0");
		expect(
			resolveProjectNode(root, { HOME: home, NVM_DIR: nvmDir }, "darwin")
				.install,
		).toMatchObject({ version: "22.2.0", manager: "fnm" });
	});

	it("skips a directory an interrupted install left without node", () => {
		const home = tempDir("home");
		install(join(home, ".nvm/versions/node/v22.20.0/bin"));
		mkdirSync(join(home, ".nvm/versions/node/v22.99.0/bin"), {
			recursive: true,
		});

		expect(
			resolveProjectNode(checkout("22"), { HOME: home }, "linux").install
				?.version,
		).toBe("22.20.0");
	});

	it("names the install command of the manager it found when none matches", () => {
		const home = tempDir("home");
		install(
			join(home, ".local/share/fnm/node-versions/v24.1.0/installation/bin"),
		);

		const resolved = resolveProjectNode(
			checkout("v22"),
			{ HOME: home },
			"linux",
		);

		expect(resolved.install).toBeUndefined();
		expect(resolved.problem).toContain(
			"No Node v22 (.nvmrc) installed under fnm",
		);
		expect(resolved.problem).toContain("`fnm install 22`");
	});

	it("says what is missing without a pin, or with one it cannot read", () => {
		const home = tempDir("home");
		expect(
			resolveProjectNode(tempDir("bare"), { HOME: home }, "linux").problem,
		).toContain("no .nvmrc or .node-version");
		expect(
			resolveProjectNode(checkout(">=22"), { HOME: home }, "linux").problem,
		).toContain('asks for ">=22"');
	});

	it("looks only where the managers' variables say without a HOME", () => {
		const cwd = process.cwd();
		const root = tempDir("cwd");
		install(join(root, ".nvm/versions/node/v22.1.0/bin"));
		process.chdir(root);
		try {
			expect(listNodeInstalls({}, "linux")).toEqual({
				installs: [],
				managers: [],
			});
		} finally {
			process.chdir(cwd);
		}
	});

	it("lists installs with one readdir per manager", () => {
		const home = tempDir("home");
		install(join(home, ".asdf/installs/nodejs/22.1.0/bin"));
		mkdirSync(join(home, ".nvm/versions/node"), { recursive: true });

		expect(listNodeInstalls({ HOME: home }, "linux")).toEqual({
			installs: [
				{
					version: "22.1.0",
					binDir: join(home, ".asdf/installs/nodejs/22.1.0/bin"),
					manager: "asdf",
				},
			],
			managers: ["nvm", "asdf"],
		});
	});
});

describe("nodeInstallCommand", () => {
	it("speaks each manager's syntax", () => {
		const v22 = { kind: "version", parts: [22] } as const;
		expect(nodeInstallCommand("nvm", v22)).toBe("nvm install 22");
		expect(nodeInstallCommand("volta", v22)).toBe("volta install node@22");
		expect(nodeInstallCommand("mise", v22)).toBe("mise install node@22");
		expect(nodeInstallCommand("asdf", v22)).toBe(
			"asdf install nodejs latest:22",
		);
		expect(nodeInstallCommand("nvm", { kind: "lts" })).toBe(
			"nvm install --lts",
		);
		expect(nodeInstallCommand("fnm", { kind: "lts" })).toBe(
			"fnm install --lts",
		);
	});
});
