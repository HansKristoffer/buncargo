/**
 * Rules about how the source is put together, each one broken at least once.
 * Fix the code rather than widening an allow-list; an entry needs a reason a
 * reviewer can check.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const SRC = import.meta.dir;
const ROOT = dirname(SRC);
const transpiler = new Bun.Transpiler({ loader: "ts" });

function sourceFiles(): string[] {
	return [...new Bun.Glob("**/*.ts").scanSync(SRC)]
		.filter((path) => !/\.test\.ts$|\.testing\.ts$/.test(path))
		.map((path) => `src/${path}`);
}

/** Every TypeScript file under `src/` and `scripts/`, tests included. */
function allTypeScriptFiles(): string[] {
	return [
		...[...new Bun.Glob("**/*.ts").scanSync(SRC)].map((path) => `src/${path}`),
		...[...new Bun.Glob("**/*.ts").scanSync(join(ROOT, "scripts"))].map(
			(path) => `scripts/${path}`,
		),
	];
}

/** Every module reachable from `entry` through relative, non-type imports. */
function importGraph(
	entry: string,
	options: { includeDynamic?: boolean } = {},
): Set<string> {
	const { includeDynamic = true } = options;
	const seen = new Set<string>();
	const pending = [resolve(ROOT, entry)];

	while (pending.length > 0) {
		const file = pending.pop() as string;
		if (seen.has(file)) continue;
		seen.add(file);

		// Without its shebang: the transpiler rejects `#!` (`src/cli/bin.ts`).
		const source = readFileSync(file, "utf8").replace(/^#!.*/, "");
		for (const { path, kind } of transpiler.scanImports(source)) {
			if (!includeDynamic && kind === "dynamic-import") continue;
			if (!path.startsWith(".")) continue;
			const base = resolve(dirname(file), path);
			const target = [base, `${base}.ts`, join(base, "index.ts")].find(
				(candidate) => candidate.endsWith(".ts") && existsSync(candidate),
			);
			if (target) pending.push(target);
		}
	}

	return new Set([...seen].map((file) => relative(ROOT, file)));
}

/** Bare (non-relative) module specifiers imported by `files`, including dynamic imports and `require`. */
function bareSpecifiers(files: Iterable<string>): string[] {
	const found: string[] = [];
	for (const file of files) {
		const source = readFileSync(join(ROOT, file), "utf8");
		for (const { path } of transpiler.scanImports(source)) {
			if (path.startsWith(".")) continue;
			found.push(`${file}: ${path}`);
		}
	}
	return found;
}

/** Every test file and test helper under `src/` and `scripts/`, but this one. */
function testFiles(): string[] {
	return allTypeScriptFiles().filter(
		(path) =>
			/\.test\.ts$|\.testing\.ts$/.test(path) &&
			path !== "src/architecture.test.ts",
	);
}

/**
 * Where a test's `source` fixes a port the machine may already use: a number
 * added to a port, a literal port given to a listener, and a literal `port:`
 * in a file that starts apps with `startDevServers`.
 */
function hostDependentPorts(source: string): string[] {
	const fromOs = [...source.matchAll(/\[([\w\s,]+)\]\s*=\s*freePorts\(/g)]
		.flatMap((match) => (match[1] ?? "").split(","))
		.map((name) => name.trim())
		.filter(Boolean);
	// `port`, `apiPort`, and whatever `freePorts` was destructured into.
	const portNames = ["port", "\\w*Port", ...fromOs].join("|");
	const computed = new RegExp(
		`(?<![\\w$.])((?:\\w+\\.)*(?:${portNames}) \\+ \\d+)\\b`,
		"g",
	);
	// The first object of the call, as far as its `port`.
	const listener = /Bun\.(?:serve|listen)\(\{[^}]*?\b(port:\s*[1-9]\d*)\b/g;
	const listen = /(\.listen\([1-9]\d*)\b/g;
	const startsApps = /\bstartDevServers\(/.test(source);
	const literal = /\b(port:\s*[1-9]\d*)\b/g;

	const found = [
		...[...source.matchAll(computed)].map((match) => match[1] ?? ""),
		...[...source.matchAll(listener)].map((match) => match[1] ?? ""),
		...[...source.matchAll(listen)].map((match) => match[1] ?? ""),
		...(startsApps
			? [...source.matchAll(literal)].map((match) => match[1] ?? "")
			: []),
	];
	return [...new Set(found)];
}

/**
 * Where `source` lets a caller relocate state through an optional `home`
 * instead of `HOME`: a `home?:` parameter or field, or a `home` defaulted in
 * a parameter list.
 */
function optionalHomeParameters(source: string): string[] {
	const optional = /\bhome(?:Dir)?\?\s*:|[(,]\s*home(?:Dir)?\s*=(?![=>])/g;
	return [...source.matchAll(optional)].map((match) => match[0].trim());
}

describe("architecture", () => {
	it("relocates state through HOME, never an optional home parameter", () => {
		// `docs/internals/core.md`: a second way to relocate `~/.buncargo`
		// outranks HOME and leaks between test files that isolate through it.
		// A test sets HOME; production takes no `home` it only a test passes.
		const allowed: Record<string, string> = {
			"src/core/state-paths.ts":
				"owns home resolution; getStateDir takes the home it resolved",
			"src/shopify/cli.ts": "the Shopify CLI's own home, not ~/.buncargo",
		};
		const offenders = sourceFiles()
			.filter((file) => !(file in allowed))
			.flatMap((file) =>
				optionalHomeParameters(readFileSync(join(ROOT, file), "utf8")).map(
					(found) => `${file}: ${found}`,
				),
			);

		expect(offenders).toEqual([]);
	});

	it("catches an optional home however it is written", () => {
		expect(
			optionalHomeParameters(
				[
					"export function statePath(home?: string) {}",
					"function find(name: string, home = homedir()) {}",
					"type Options = { homeDir?: string };",
				].join("\n"),
			),
		).toHaveLength(3);
		expect(
			optionalHomeParameters(
				[
					"const home = resolveUserHome();",
					"function find(home: string) {}",
					"const same = home === other;",
				].join("\n"),
			),
		).toEqual([]);
	});

	it("reads BUNCARGO_* and CI only through core/runtime-flags.ts", () => {
		// Tests inject a plain environment into the getters there, and nothing
		// is captured at import time.
		const allowed: Record<string, string> = {
			"src/core/runtime-flags.ts": "the single reader",
		};
		const read = /\benv(?:\.|\[["'])(BUNCARGO_\w+|CI)\b(?!["']?\]?\s*=[^=])/g;
		// A name held in a constant escapes `read`: `env[NAME]` is a read too.
		const named = /\bconst\s+\w+\s*=\s*["'](BUNCARGO_\w+)["']/g;

		const offenders = sourceFiles()
			.filter((file) => !(file in allowed))
			.flatMap((file) => {
				const source = readFileSync(join(ROOT, file), "utf8");
				return [...source.matchAll(read), ...source.matchAll(named)].map(
					(match) => `${file}: ${match[1]}`,
				);
			});

		expect(offenders).toEqual([]);
	});

	it("removes volumes only through container-runtime/prune.ts", () => {
		// AGENTS.md: volumes are databases. `removeVolumesOf` there is what
		// `prune`, `gc` and the sweep call once they have decided, and it
		// records each removal (`removal-log.ts`), so `status` and `doctor`
		// can say who removed a volume. A second caller would remove silently.
		const allowed: Record<string, string> = {
			"src/container-runtime/prune.ts": "the single caller",
		};
		const offenders = sourceFiles()
			.filter((file) => !(file in allowed))
			.filter((file) =>
				readFileSync(join(ROOT, file), "utf8").includes(".removeVolumes("),
			);

		expect(offenders).toEqual([]);
	});

	it("never hides the container runtime by emptying PATH", () => {
		// With PATH empty, Bun falls back to /usr/bin and finds the real
		// `docker`; a watchdog or sweep run that way with an isolated HOME sees
		// every stack on the machine as unowned. Keep the test preload's stubs
		// on PATH, or use a directory of your own, and point DOCKER_HOST at
		// nothing. This happened in a test and in scripts/verify-package.ts.
		const allowed: Record<string, string> = {
			"src/core/tool-binary.test.ts":
				"calls lookupOnPath, a pure function, with an empty PATH; spawns nothing",
			"src/core/process/user-scope.test.ts":
				"calls inOwnUserScope, which only builds argv; spawns nothing",
		};
		const emptied = /\bPATH\s*[:=]\s*(["'`])\1/;
		const offenders = allTypeScriptFiles()
			.filter((file) => !(file in allowed))
			.filter((file) => emptied.test(readFileSync(join(ROOT, file), "utf8")));

		expect(offenders).toEqual([]);
	});

	it("takes every port a test listens on, or starts an app on, from the OS", () => {
		// A fixed port is free on the machine that wrote the test: 10100 was
		// held by another repository's dev stack here, and `api + 1` by a
		// process on a macOS runner, where a 404 counted as the app being up.
		// `freePorts` (src/core/test-env.testing.ts) hands out ports nothing
		// listens on. A port in a config that is only planned, never bound,
		// is not this rule's business.
		const allowed: Record<string, string> = {
			"src/docker-compose/services/service.test.ts: config.port + 10":
				"a fake allocator's offset, in a test that binds nothing",
			"src/docker-compose/services/service.test.ts: config.secondaryPort + 10":
				"the same fake allocator",
			"src/core/process/port-drift.test.ts: port: 8021":
				"a holder row for the pure drift decision; the apps it starts use freePorts",
		};
		const offenders = testFiles()
			.flatMap((file) =>
				hostDependentPorts(readFileSync(join(ROOT, file), "utf8")).map(
					(found) => `${file}: ${found}`,
				),
			)
			.filter((offender) => !(offender in allowed));

		expect(offenders).toEqual([]);
	});

	it("catches a fixed or computed port however it is written", () => {
		const found = (source: string) => hostDependentPorts(source);

		expect(found("const [api] = freePorts(1);\nconst web = api + 1;")).toEqual([
			"api + 1",
		]);
		expect(found("devCommand: serve(port + 1)")).toEqual(["port + 1"]);
		expect(found("Bun.serve({\n\tport: 3000,\n\tfetch })")).toEqual([
			"port: 3000",
		]);
		expect(found("`Bun.listen({hostname: h, port:10100, socket})`")).toEqual([
			"port:10100",
		]);
		expect(found("server.listen(8080, () => {})")).toEqual([".listen(8080"]);
		expect(
			found("await startDevServers(resolveApps({ app: { port: 47001 } }))"),
		).toEqual(["port: 47001"]);

		expect(
			found(
				[
					"const [api, web] = freePorts(2);",
					"Bun.serve({ port: api, fetch });",
					"Bun.listen({ hostname: h, port: 0, socket });",
					"server.listen(port, '127.0.0.1');",
					"const config = { apps: { api: { port: 3000 } } };",
					"const total = reports + 1;",
				].join("\n"),
			),
		).toEqual([]);
	});

	it("attaches every doc comment to a declaration", () => {
		// A doc comment directly above another documents nothing: the editor
		// and the reader take the second as the declaration's. One added
		// between a function and its own doc took that function's
		// documentation away.
		const stacked = /\*\/\n[ \t]*\/\*\*/;
		const offenders = allTypeScriptFiles().filter((file) =>
			stacked.test(readFileSync(join(ROOT, file), "utf8")),
		);

		expect(offenders).toEqual([]);
	});

	it("keeps the hosts daemon bundle free of the CLI side", () => {
		// dist/hostsd.js is the one file a root launchd job executes. The client
		// reaches for the container runtimes to name a :443 squatter, and
		// core/utils pulls in port allocation and the host plan.
		const graph = importGraph("src/cli/hostsd.ts");
		const forbidden = [...graph].filter(
			(file) =>
				file === "src/core/hosts/daemon-client.ts" ||
				file === "src/core/utils.ts" ||
				/^src\/(container-runtime|docker|apple-container|environment|config)\//.test(
					file,
				),
		);

		expect(graph.has("src/core/hosts/daemon.ts")).toBe(true);
		expect(forbidden).toEqual([]);
	});

	it("keeps the sweep out of the watchdog module every run loads", () => {
		// core/watchdog.ts is on every run's path to ensureWatchdog. Its loop
		// needs only the sweep's types; a value import once tripled its graph.
		const graph = importGraph("src/core/watchdog.ts");
		expect(graph.has("src/container-runtime/sweep.ts")).toBe(false);
	});

	it("keeps the authoring entry free of what runs an environment", () => {
		// Every config load imports `buncargo`; it once pulled in the whole
		// library (about 360 modules). The environment, the loader and the
		// CLI are `buncargo/api`.
		const forbidden = [...importGraph("src/index.ts")].filter((file) =>
			/^src\/(api|cli|environment|loader|container-runtime|docker|apple-container|typecheck|planning|config\/validation|engine-checks)\//.test(
				file,
			),
		);

		expect(forbidden).toEqual([]);
	});

	it("keeps the authoring entry free of engine-checks and bare typescript imports", () => {
		// `buncargo/engine-checks` is an opt-in subpath with an optional
		// TypeScript peer dependency; `src/index.ts` and everything it reaches
		// must never import `src/engine-checks/*` or bare specifier `typescript`.
		const graph = importGraph("src/index.ts");
		const engineCheckFiles = [...graph].filter((file) =>
			file.startsWith("src/engine-checks/"),
		);
		const typescriptImports = bareSpecifiers(graph).filter((entry) =>
			/: typescript(?:\/|$)/.test(entry),
		);

		expect(engineCheckFiles).toEqual([]);
		expect(typescriptImports).toEqual([]);

		// Prove the bare-specifier detector catches `typescript` where it actually lives.
		const engineChecksTypescript = bareSpecifiers(
			importGraph("src/engine-checks/index.ts"),
		).filter((entry) => /: typescript(?:\/|$)/.test(entry));
		expect(engineChecksTypescript.length).toBeGreaterThan(0);
	});

	it("keeps the entry points loaded inside users' apps small", () => {
		// vite.config.ts, next.config.ts, browser bundles and app servers load
		// these. Any new module here ships into every project's app; keep each
		// one a leaf.
		const pinned: Record<string, string[]> = {
			"src/vite/index.ts": [
				"src/vite/index.ts",
				"src/vite/resolve.ts",
				"src/core/tailscale.ts",
				"src/core/runtime-flags.ts",
				"src/core/connect/origin.ts",
			],
			"src/next/index.ts": [
				"src/next/index.ts",
				"src/next/app.ts",
				"src/vite/resolve.ts",
				"src/core/tailscale.ts",
				"src/core/runtime-flags.ts",
				"src/core/connect/origin.ts",
			],
			"src/client/index.ts": ["src/client/index.ts"],
			"src/runtime/index.ts": [
				"src/runtime/index.ts",
				"src/client/index.ts",
				"src/core/runtime-flags.ts",
				"src/core/connect/origin.ts",
			],
		};

		for (const [entry, allowed] of Object.entries(pinned)) {
			expect([...importGraph(entry)].sort()).toEqual([...allowed].sort());
		}
	});

	it("keeps buncargo/firebase free of the egress proxy, Infisical runtime, registry and process table on config load", () => {
		const graph = importGraph("src/firebase/index.ts", {
			includeDynamic: false,
		});
		const forbidden = [...graph].filter(
			(file) =>
				file === "src/core/egress-guard/proxy.ts" ||
				/^src\/core\/secrets\/(auth|fetch|http|app-secrets)\.ts$/.test(file) ||
				file === "src/core/file-lock.ts" ||
				// Only doctor's Functions worker check reads these, lazily.
				file === "src/core/process/process-table.ts" ||
				file === "src/core/run-registry.ts",
		);
		expect(forbidden).toEqual([]);
	});

	it("keeps costly Node built-ins off the path every command loads", () => {
		// On a cold start each pulls in Bun's node:stream stack: together about
		// 20 ms of a 30 ms `--version`. picocolors reads `process.stdout.isTTY`
		// at import, which costs the same. Code that needs one loads it where it
		// is used (`await import`, `process.getBuiltinModule`); hashes use
		// `sha256Hex` in core/sha256.ts.
		const costly = new Set([
			"node:crypto",
			"node:http",
			"node:https",
			"node:net",
			"node:readline",
			"node:tls",
			"node:tty",
			"picocolors",
		]);
		const entries = [
			"src/cli/bin.ts",
			"src/cli/run-cli.ts",
			"src/loader/index.ts",
			"src/environment/index.ts",
		];
		const imports = entries.flatMap((entry) =>
			[...importGraph(entry, { includeDynamic: false })].flatMap((file) =>
				transpiler
					.scanImports(
						readFileSync(join(ROOT, file), "utf8").replace(/^#!.*/, ""),
					)
					.filter(
						({ path, kind }) => kind !== "dynamic-import" && costly.has(path),
					)
					.map(({ path }) => `${file} imports ${path}`),
			),
		);
		expect([...new Set(imports)]).toEqual([]);
	});
});

/** The text between the parenthesis at `open` and the one that closes it. */
function parenthesized(source: string, open: number): string {
	let depth = 0;
	for (let index = open; index < source.length; index++) {
		if (source[index] === "(") depth++;
		if (source[index] === ")") depth--;
		if (depth === 0) return source.slice(open + 1, index);
	}
	return source.slice(open + 1);
}

/** AGENTS.md's guardrails for live machine state, where a grep can hold them. */
describe("guardrails", () => {
	it("never kills processes by pattern or by name across the machine", () => {
		// `pkill -f` and `killall` reach every matching process of the user,
		// including the developer's own dev stacks beside this checkout. Stop
		// the pids a run captured, or go through `buncargo stop`.
		// `pkill` with `-f` among its flags (`-9 -f`, `-fx`) or `--full`.
		const bulkKill =
			/\bkillall\b|\bpkill(?:["'`,\s]+-\w+)*["'`,\s]+(?:-\w*f\w*|--full)\b/;
		const offenders = allTypeScriptFiles()
			.filter((file) => file !== "src/architecture.test.ts")
			.filter((file) => {
				// Without comments, so one that warns against `pkill -f` passes.
				const source = readFileSync(join(ROOT, file), "utf8");
				return bulkKill.test(transpiler.transformSync(source));
			});

		expect(offenders).toEqual([]);
	});

	it("starts a library environment in a test with watchdog: false", () => {
		// Otherwise each start() spawns the machine-wide watchdog, a process the
		// test never stops (CODING_STANDARDS.md, "Tests pin behaviour").
		// `env.start(`, `second.env.start(`, `env.withSuffix(name).start(`.
		const call =
			/(?:^|[=(,;?:]|\bawait|\breturn)\s*(?:\w+\.)?(?:env|environment|session)(?:\s*\.\w+\([^()]*\))*\s*\.start(?=\()/gm;
		const offenders = testFiles().flatMap((file) => {
			// Without comments, so one that names `env.start()` is not a call.
			const source = transpiler.transformSync(
				readFileSync(join(ROOT, file), "utf8"),
			);
			return [...source.matchAll(call)]
				.map((match) => {
					const open = (match.index ?? 0) + match[0].length;
					return parenthesized(source, open);
				})
				.filter((args) => !/\bwatchdog:\s*false\b/.test(args))
				.map((args) => `${file}: start(${args.replace(/\s+/g, " ")})`);
		});

		expect(offenders).toEqual([]);
	});
});
