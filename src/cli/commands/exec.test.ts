import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { offsetClaimsOf } from "../../core/offset-claims";
import { envWith, useTempDirs } from "../../core/test-env.testing";
import { loadDevEnv } from "../../loader";
import { CLI, runCli } from "../cli.testing";
import { withAppendedArgs } from "../signal-forward";

const tempDir = useTempDirs();
function fixture() {
	const root = tempDir("buncargo-exec-");
	mkdirSync(join(root, "packages/api"), { recursive: true });
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({ workspaces: ["packages/*"] }),
	);
	writeFileSync(
		join(root, "input.env"),
		"DATABASE_URL=stale\nFIXTURE_DEFAULT=file\n",
	);
	writeFileSync(
		join(root, "dev.config.ts"),
		`export default {projectPrefix:'exec',services:{postgres:{port:5432}},apps:{api:{port:3000,devCommand:false,cwd:'packages/api',staticEnv:{APP_ONLY:'yes'}}},options:{envFiles:['input.env']},env:(_p,_u,ctx)=>({FROM_INPUT:ctx.env.FIXTURE_DEFAULT}),prisma:{},migrations:[{name:'never',command:'exit 99'}],seed:{command:'exit 99'}};`,
	);
	return root;
}

describe("withAppendedArgs", () => {
	it("keeps a bare command a shell string", () => {
		expect(withAppendedArgs("bun scripts/seed.ts", [])).toBe(
			"bun scripts/seed.ts",
		);
	});

	// Positional parameters: the shell never re-parses what was passed.
	it("passes extra args to sh as positional parameters", () => {
		expect(withAppendedArgs("bun seed.ts", ["a b", "$HOME"])).toEqual([
			"sh",
			"-c",
			'bun seed.ts "$@"',
			"sh",
			"a b",
			"$HOME",
		]);
	});
});

it("exec passes argv unchanged and uses app environment/cwd from a nested invocation", async () => {
	const root = fixture();
	const args = [
		"space value",
		"a'b",
		'a"b',
		"$HOME",
		"$(touch injected)",
		";",
		"--cwd=child",
	];
	const result = runCli(join(root, "packages/api"), [
		"exec",
		"--app=api",
		"--",
		process.execPath,
		"-e",
		"process.stdout.write(JSON.stringify({args:process.argv.slice(1),cwd:process.cwd(),db:process.env.DATABASE_URL,app:process.env.APP_ONLY,source:process.env.FROM_INPUT}))",
		...args,
	]);
	expect(result.exitCode).toBe(0);
	const output = JSON.parse(result.stdout);
	expect(output.args).toEqual(args);
	expect(output.cwd).toBe(join(root, "packages/api"));
	expect(output.app).toBe("yes");
	expect(output.source).toBe("file");
	const env = await loadDevEnv({ cwd: root });
	expect(output.db).toBe(env.prisma?.getDatabaseUrl());
	expect(offsetClaimsOf(root)).toEqual({});
	expect(existsSync(join(root, "injected"))).toBe(false);
	const explicit = runCli(join(root, "packages/api"), [
		"exec",
		"--app=api",
		"--cwd=.",
		"--",
		process.execPath,
		"-e",
		"process.stdout.write(process.cwd())",
	]);
	expect(explicit.exitCode).toBe(0);
	expect(explicit.stdout).toBe(root);
});

it("propagates child exit status and rejects unknown app names", () => {
	const root = fixture();
	const result = runCli(root, [
		"exec",
		"--",
		process.execPath,
		"-e",
		"process.exit(17)",
	]);
	expect(result.exitCode).toBe(17);
	const missing = runCli(root, [
		"exec",
		"--app=missing",
		"--",
		process.execPath,
		"-e",
		"process.exit(99)",
	]);
	expect(missing.exitCode).toBe(1);
	expect(missing.stderr + missing.stdout).toContain('Unknown app "missing"');

	const noCommand = runCli(root, ["exec"]);
	expect(noCommand.exitCode).toBe(1);
	expect(noCommand.stderr).toContain("Provide a command after --");
	expect(noCommand.stderr).toContain('Run "bunx buncargo exec --help"');
});

it("reloads dotenv input on later calls and resolves root/nested calls identically", async () => {
	const root = fixture();
	const first = await loadDevEnv({ cwd: root });
	writeFileSync(join(root, "input.env"), "FIXTURE_DEFAULT=changed\n");
	const next = await loadDevEnv({ cwd: join(root, "packages/api") });
	expect((first.buildEnvVars() as Record<string, string>).FROM_INPUT).toBe(
		"file",
	);
	expect((next.buildEnvVars() as Record<string, string>).FROM_INPUT).toBe(
		"changed",
	);
	expect(next.ports).toEqual(first.ports);
});

it("forwards interruption to the child and returns the shell signal exit status", async () => {
	const root = fixture();
	const observed = join(root, "signal.txt");
	const child = Bun.spawn(
		[
			...CLI,
			"exec",
			"--",
			process.execPath,
			"-e",
			`process.on('SIGINT',()=>{require('node:fs').writeFileSync(${JSON.stringify(observed)},'SIGINT');process.exit(0)});console.log('READY');setInterval(()=>{},1000);`,
		],
		{ cwd: root, env: envWith(), stdout: "pipe", stderr: "pipe" },
	);
	try {
		const reader = child.stdout.getReader();
		const first = await reader.read();
		expect(new TextDecoder().decode(first.value)).toContain("READY");
		reader.releaseLock();
		child.kill("SIGINT");
		expect(await child.exited).toBe(130);
		expect(await Bun.file(observed).text()).toBe("SIGINT");
	} finally {
		child.kill();
		await child.exited;
	}
});
