import { afterEach, beforeEach, expect, it } from "bun:test";
import {
	chmodSync,
	cpSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMilestoneScanner } from "../core/process/milestones";
import { removeTempDir, useTempHome } from "../core/test-env.testing";
import { createDevEnvironment } from "../environment";
import type {
	ExecResult,
	GeneratedFileContext,
	IntegrationAppContext,
} from "../types";
import { emulatorTmpDir, firebase } from "./index";
import { FIREBASE_WATCH_IGNORE } from "./watch-path";

useTempHome("all");

// Rebuilt functions never reached the emulator in a checkout under a hidden
// folder (`~/.t3/worktrees/…`): firebase-tools' watcher ignores any path
// with a dot folder in it. This runs the integration's own command and env
// against a CLI that finds and watches `functions.source` the way
// firebase-tools does, then edits a function.

/**
 * A stand-in for `firebase emulators:start`: the project directory is the
 * `--config` path's folder, not resolved (`detectProjectRoot`), the source
 * is joined to it (`Config.path()`), and a change reloads the function list
 * unless its absolute path matches the CLI's ignore rule (chokidar 3 and 4
 * both test it against the absolute path).
 */
const FAKE_CLI = `
const { readFileSync, watch } = require("node:fs");
const { dirname, join, resolve } = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("13.31.1"); process.exit(0); }
const config = args[args.indexOf("--config") + 1];
const projectDir = dirname(resolve(process.cwd(), config));
const source = JSON.parse(readFileSync(join(projectDir, config.split(/[\\\\/]/).pop()), "utf8")).functions.source;
const functionsDir = join(projectDir, source);
const ignored = new RegExp(${JSON.stringify(FIREBASE_WATCH_IGNORE.source)});
const load = () => {
	const names = readFileSync(join(functionsDir, "index.js"), "utf8").match(/exports\\.\\w+/g).map((n) => n.slice(8));
	console.log("✔  functions: Loaded functions definitions from source: " + names.join(", ") + ".");
};
console.log('i  functions: Watching "' + functionsDir + '" for Cloud Functions...');
load();
console.log("✔  All emulators ready! It is now safe to connect your app.");
let timer;
watch(functionsDir, { recursive: true }, (_event, file) => {
	if (!file || ignored.test(join(functionsDir, String(file)))) return;
	clearTimeout(timer);
	timer = setTimeout(load, 20);
});
setInterval(() => {}, 60_000);
`;

let base = "";
let checkout = "";

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "buncargo-fn-reload-"));
	checkout = join(base, ".worktrees", "shop");
	mkdirSync(join(checkout, "src"), { recursive: true });
	mkdirSync(join(checkout, "dist", "functions"), { recursive: true });
	mkdirSync(join(checkout, "node_modules", ".bin"), { recursive: true });
	writeFileSync(join(checkout, "package.json"), "{}");
	writeFileSync(join(checkout, "fake-firebase.cjs"), FAKE_CLI);
	const bin = join(checkout, "node_modules", ".bin", "firebase");
	writeFileSync(
		bin,
		`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(checkout, "fake-firebase.cjs"))} "$@"\n`,
	);
	chmodSync(bin, 0o755);
	writeFileSync(
		join(checkout, "firebase.json"),
		JSON.stringify({
			functions: { source: "dist/functions" },
			emulators: { functions: { port: 5001 }, ui: { enabled: false } },
		}),
	);
	writeFileSync(join(checkout, "src", "index.js"), "exports.api = 1;\n");
	cpSync(join(checkout, "src"), join(checkout, "dist", "functions"), {
		recursive: true,
	});
});

afterEach(() => {
	removeTempDir(emulatorTmpDir(checkout));
	removeTempDir(base);
});

/** A build that copies `src` over the bundle, keeping its folder. */
async function copyBuild(): Promise<ExecResult> {
	cpSync(join(checkout, "src"), join(checkout, "dist", "functions"), {
		recursive: true,
	});
	return { exitCode: 0, stdout: "", stderr: "" };
}

it("reloads the functions after a watch rebuild in a checkout under a hidden folder", async () => {
	const integration = firebase({
		projectId: "demo-reload",
		persist: false,
		functionsBuild: {
			command: "build",
			watch: { paths: ["src"], debounceMs: 10 },
		},
	});
	const env = createDevEnvironment(
		{ projectPrefix: "reload", services: {}, integrations: [integration] },
		{ root: checkout },
	);
	const generated = env.generatedFiles?.find(
		(entry) => entry.path === "firebase.buncargo.json",
	);
	writeFileSync(
		join(checkout, "firebase.buncargo.json"),
		generated?.render({ ports: env.ports } as GeneratedFileContext) ?? "",
	);
	const app = env.apps.firebase as IntegrationAppContext["config"];
	const context: IntegrationAppContext = {
		name: "firebase",
		config: app,
		root: checkout,
		workspaceId: "test",
	};

	await integration.hooks?.beforeServers?.({
		root: checkout,
		selectedApps: ["firebase"],
		ports: env.ports,
		exec: copyBuild,
	} as never);
	const appEnv = integration.appEnv?.(context) ?? {};

	// The CLI is given the project through a link with no hidden folder.
	const configPath = appEnv.BUNCARGO_FIREBASE_CONFIG ?? "";
	expect(FIREBASE_WATCH_IGNORE.test(configPath)).toBe(false);
	const link = join(configPath, "..");
	expect(lstatSync(link).isSymbolicLink()).toBe(true);
	expect(readlinkSync(link)).toBe(checkout);

	const steps: string[] = [];
	const loads: string[] = [];
	const waiters: { done: () => boolean; resolve: () => void }[] = [];
	const settle = () => {
		for (const waiter of waiters) if (waiter.done()) waiter.resolve();
	};
	const until = (done: () => boolean) => {
		const reached = Promise.withResolvers<void>();
		waiters.push({ done, resolve: reached.resolve });
		settle();
		return reached.promise;
	};

	// The command ends in `exec` of the CLI, so the kill below reaches it.
	const child = Bun.spawn(["/bin/sh", "-c", String(app.devCommand)], {
		cwd: checkout,
		env: { ...process.env, ...appEnv },
		stdout: "pipe",
		stderr: "inherit",
	});
	const scanner = createMilestoneScanner(app.milestones ?? []);
	const reading = (async () => {
		const decoder = new TextDecoder();
		const reader = child.stdout.getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return;
			for (const { text } of scanner.push(decoder.decode(value))) {
				if (text.startsWith("functions loaded")) loads.push(text);
			}
			settle();
		}
	})();

	const running = new AbortController();
	try {
		await until(() => loads.length >= 1);
		expect(loads).toEqual(["functions loaded: 1"]);

		await integration.onAppReady?.({
			...context,
			ports: env.ports,
			urls: env.urls,
			loopbackUrls: env.loopbackUrls,
			signal: running.signal,
			restart: async () => false,
			step: (text) => {
				steps.push(text);
				settle();
			},
		});

		// A recursive watch can attach after it returns (macOS FSEvents): a
		// change it never saw is written again until the rebuild comes.
		for (
			let edit = 2;
			!steps.some((s) => s.startsWith("functions rebuilt"));
			edit++
		) {
			const names = Array.from(
				{ length: edit },
				(_, i) => `exports.f${i} = 1;`,
			);
			writeFileSync(join(checkout, "src", "index.js"), `${names.join("\n")}\n`);
			await Promise.race([
				until(() => steps.some((s) => s.startsWith("functions rebuilt"))),
				Bun.sleep(250),
			]);
		}
		expect(steps[0]).toMatch(
			/^functions rebuild started \(src\/index\.js changed\)$/,
		);

		// The emulator saw the new bundle and listed its functions again.
		await until(() => loads.length >= 2);
		expect(loads[1]).toMatch(/^functions loaded: [2-9]\d*$/);
		// The step a script waits for: the reload that read the rebuilt bundle.
		await until(() => steps.some((s) => s.startsWith("functions reloaded")));
		expect(steps.find((s) => s.startsWith("functions reloaded"))).toMatch(
			/^functions reloaded: [2-9]\d* \(src\/index\.js changed/,
		);
	} finally {
		running.abort();
		child.kill();
		await child.exited;
		await reading;
	}
}, 15_000);
