import { expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { offsetClaimsOf } from "../../core/offset-claims";
import { NOT_CI, useTempDirs } from "../../core/test-env.testing";
import { runCli } from "../cli.testing";

const tempDir = useTempDirs();
function fixture() {
	const root = tempDir("buncargo-run-");
	mkdirSync(join(root, "packages/api"), { recursive: true });
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({ workspaces: ["packages/*"] }),
	);
	writeFileSync(
		join(root, "dev.config.ts"),
		`export default {projectPrefix:'run',services:{},apps:{api:{port:3000,devCommand:false,cwd:'packages/api',staticEnv:{APP_ONLY:'yes'}}},tasks:{
			'shop:seed':{command:'printf "%s|%s|" "$APP_ONLY" "$PWD"; printf "%s,"',app:'api',description:'Seed the store'},
			fail:{command:'exit 7'},
		},setupChecks:[{name:'marker',check:({root})=>require('node:fs').existsSync(root+'/marker'),fix:'touch marker'}]};`,
	);
	return root;
}

function buncargo(root: string, ...args: string[]) {
	// CI makes `setup` apply fixes on its own; the tests run on CI too.
	return runCli(root, args, { env: NOT_CI });
}

it("runs a task with its app's env and cwd, appending argv unparsed", () => {
	const root = fixture();
	const result = buncargo(root, "run", "shop:seed", "--", "a b", "$HOME");
	expect(result.stdout).toBe(`yes|${join(root, "packages/api")}|a b,$HOME,`);
	expect(result.exitCode).toBe(0);
	// Reads ports like exec does: no allocation state for a task without services.
	expect(offsetClaimsOf(root)).toEqual({});
});

it("lists tasks, propagates exit codes and names unknown tasks", () => {
	const root = fixture();
	const listing = buncargo(root, "run");
	expect(listing.stdout).toContain("shop:seed  Seed the store");
	expect(listing.stdout).toContain("fail       exit 7");

	expect(buncargo(root, "run", "fail").exitCode).toBe(7);

	const unknown = buncargo(root, "run", "nope");
	expect(unknown.exitCode).toBe(1);
	expect(unknown.stderr).toContain('Unknown task "nope"');
	expect(unknown.stderr).toContain("Available tasks: shop:seed, fail");
});

it("runs the tasks of the profile it is given, and points at a profile's task", () => {
	const root = fixture();
	writeFileSync(
		join(root, "dev.config.ts"),
		`export default {projectPrefix:'run',services:{},apps:{api:{port:3000,devCommand:false}},
			tasks:{hello:{command:'printf hello'},gone:{command:'printf gone'}},
			profiles:{fn:{tasks:{fn:{command:'printf fn',description:'Build functions'},hello:{command:'printf hello-fn'},gone:false}}}};`,
	);

	const base = buncargo(root, "run", "hello");
	expect(base.stdout).toBe("hello");
	const overridden = buncargo(root, "run", "hello", "--profile=fn");
	expect(overridden.stdout).toBe("hello-fn");
	const added = buncargo(root, "run", "fn", "--profile=fn");
	expect(added.stdout).toBe("fn");
	expect(added.exitCode).toBe(0);

	const listed = buncargo(root, "run", "--profile=fn");
	expect(listed.stdout).toContain("fn     Build functions");
	expect(listed.stdout).not.toContain("gone");

	const outside = buncargo(root, "run", "fn");
	expect(outside.exitCode).toBe(1);
	expect(outside.stderr).toContain(
		'"fn" is a profile task: run it with --profile=fn',
	);
	expect(outside.stderr).toContain("Available tasks: hello, gone");
	const removed = buncargo(root, "run", "gone", "--profile=fn");
	expect(removed.stderr).toContain('Unknown task "gone"');
});

it("setup only reports without a terminal, and fixes with --yes", () => {
	const root = fixture();
	const report = buncargo(root, "setup");
	expect(report.exitCode).toBe(1);
	expect(existsSync(join(root, "marker"))).toBe(false);
	expect(report.stderr).toContain("bunx buncargo setup --yes");

	const result = buncargo(root, "setup", "--yes");
	expect(result.exitCode).toBe(0);
	expect(existsSync(join(root, "marker"))).toBe(true);
	// The core checks' fixes, alongside the config's.
	expect(readFileSync(join(root, ".gitignore"), "utf8")).toContain(
		".buncargo/",
	);
	expect(result.stdout).toContain("All 4 checks pass.");

	// Idempotent: a ready checkout changes nothing.
	expect(buncargo(root, "setup").exitCode).toBe(0);
});

it("setup batches generated paths once per check, fix and recheck", () => {
	const root = tempDir("buncargo-setup-");
	const trace = join(root, "git-trace");
	const ignore = join(root, ".gitignore");
	const before = ".buncargo/\n*.generated.ts\n!keep.generated.ts\n";
	writeFileSync(ignore, before);
	writeFileSync(join(root, "package.json"), "{}");
	writeFileSync(
		join(root, "dev.config.ts"),
		`export default {
			projectPrefix: "setup", services: {}, apps: {},
			generatedFiles: ["a.generated.ts", "keep.generated.ts", "src/b.generated.ts"]
				.map(path => ({ path, gitignore: true, render: () => "" })),
		};`,
	);
	Bun.spawnSync(["git", "init", "-q"], { cwd: root });

	const result = runCli(root, ["setup", "--yes"], {
		env: { GIT_TRACE2_EVENT: trace },
	});
	expect(result.exitCode).toBe(0);
	expect(result.stderr).toContain("not ignored: keep.generated.ts");
	expect(result.stdout).toContain("All 3 checks pass.");
	expect(readFileSync(ignore, "utf8")).toBe(`${before}keep.generated.ts\n`);
	expect(
		readFileSync(trace, "utf8").match(/"name":"check-ignore"/g),
	).toHaveLength(3);
});

it("skips Infisical when a task declares secrets: false", () => {
	const root = fixture();
	writeFileSync(
		join(root, "dev.config.ts"),
		`export default {
			projectPrefix: 'run-nosec',
			secrets: { projectId: 'proj-1', environment: 'dev', siteUrl: 'http://127.0.0.1:1' },
			services: {},
			apps: { api: { port: 3000, devCommand: false, secrets: { path: '/api' } } },
			tasks: {
				logins: { command: 'printf offline-ok', app: 'api', secrets: false },
			},
		};`,
	);
	// Point Infisical at a nonexistent binary: if secrets were touched, this would fail.
	const result = runCli(root, ["run", "logins"], {
		env: { ...NOT_CI, BUNCARGO_INFISICAL_PATH: "/bin/false" },
	});
	expect(result.exitCode).toBe(0);
	expect(result.stdout).toBe("offline-ok");
	expect(result.stderr).toBe("");
});

it("hints to pass task flags after -- and honors BUNCARGO_CLI_NAME", () => {
	const root = fixture();
	const result = runCli(root, ["run", "shop:seed", "--json"], {
		env: { ...NOT_CI, BUNCARGO_CLI_NAME: "kanpla-buncargo" },
	});
	expect(result.exitCode).toBe(1);
	expect(result.stderr).toContain("Unknown flag: --json");
	expect(result.stderr).toContain(
		"Pass task arguments after `--`: kanpla-buncargo run shop:seed -- --json",
	);
});
