import { describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { RunEntry } from "../../core/run-registry";
import { startFakeInfisical } from "../../core/secrets/fake-infisical.testing";
import {
	type EnvOverrides,
	fakeBinary,
	freePorts,
	NOT_CI,
	useTempDirs,
} from "../../core/test-env.testing";
import { spawnCli } from "../cli.testing";

const tempDir = useTempDirs();

/**
 * A checkout with `services` (one Postgres by default) and a `docker` that
 * records every call as `<pid of its caller> <args>` in `docker.log` beside
 * it and runs `onCall` (shell, with `$*` the args). `config` is appended to
 * the config object, so `,apps:{...}` replaces its empty apps.
 */
function stubbedCheckout(
	prefix: string,
	{
		onCall = "",
		config = "",
		services = "{postgres:{port:5432,healthCheck:false}}",
	} = {},
) {
	const root = tempDir("buncargo-ci-");
	const log = join(root, "docker.log");
	writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: [] }));
	writeFileSync(
		join(root, "dev.config.ts"),
		`export default {projectPrefix:'${prefix}',services:${services},apps:{}${config}};`,
	);
	const docker = fakeBinary(
		root,
		"docker",
		`echo "$PPID $*" >> "${log}"\n${onCall}\nexit 0\n`,
	);
	return {
		root,
		run: (args: string[], env: EnvOverrides = {}) =>
			spawnCli(root, ["ci", ...args], {
				env: {
					HOME: join(root, "home"),
					BUNCARGO_CONTAINER_BINARY: docker,
					...env,
				},
			}),
		calls: () => readFileSync(log, "utf-8").trim().split("\n"),
	};
}

/** A `prisma` on the checkout's `prisma.cwd` that runs `body` (shell). */
function stubPrisma(root: string, body: string) {
	const bin = join(root, "packages/prisma/node_modules/.bin");
	mkdirSync(bin, { recursive: true });
	fakeBinary(bin, "prisma", body);
}

/** A `prisma` that records its args in `prisma.log` and exits `exitCode`. */
const recordingPrisma = (root: string, exitCode = 0) =>
	stubPrisma(root, `echo "$*" >> "${root}/prisma.log"\nexit ${exitCode}\n`);

it("runs the command without fetching app or config-level secrets", async () => {
	const infisical = startFakeInfisical();
	const checkout = stubbedCheckout("cisec", {
		services: "{}",
		config: `,apps:{api:{port:3000,devCommand:false,secrets:{projectId:'api'}}},secrets:{projectId:'shared',siteUrl:${JSON.stringify(infisical.siteUrl)}}`,
	});

	try {
		const result = await checkout.run(
			["--migrate", "--", process.execPath, "-e", "console.log('ran')"],
			{ HOME: infisical.home, BUNCARGO_INFISICAL_PATH: infisical.cliPath },
		);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("ran");
		expect(infisical.requests).toEqual([]);
		expect(infisical.cliCalls()).toEqual([]);
	} finally {
		infisical.stop();
	}
});

/**
 * The stack comes down, volumes included, however the run ends. `docker`
 * is a fake that records its calls; the signals come from the fake or the
 * command itself, at the moment each case is about.
 */
describe("ci teardown", () => {
	const cases = [
		{
			name: "the command fails",
			command: ["sh", "-c", "exit 3"],
			exitCode: 3,
		},
		{
			name: "SIGINT arrives while the command runs",
			command: ["sh", "-c", "kill -INT $PPID; exec sleep 30"],
			exitCode: 130,
		},
		{
			name: "SIGTERM arrives while the command runs",
			command: ["sh", "-c", "kill -TERM $PPID; exec sleep 30"],
			exitCode: 143,
		},
		{
			name: "starting the containers fails",
			fake: { up: 'echo "pull denied" >&2; exit 1' },
			exitCode: 1,
		},
		{
			name: "SIGINT arrives while the containers start",
			fake: { up: "kill -INT $PPID" },
			exitCode: 130,
		},
		{
			name: "SIGINT arrives while the stack comes down",
			fake: { down: "kill -INT $PPID" },
			exitCode: 130,
		},
	];

	for (const { name, command = ["true"], fake = {}, exitCode } of cases) {
		it(`removes the stack when ${name}`, async () => {
			const on = (step: "up" | "down") =>
				`*" ${step}"*) ${fake[step as keyof typeof fake] ?? ":"}; echo "${step} finished" >> "$(dirname "$0")/docker.log" ;;`;
			const checkout = stubbedCheckout("citd", {
				onCall: `case "$*" in\n  ${on("up")}\n  ${on("down")}\nesac`,
			});

			const result = await checkout.run(["--", ...command]);

			expect(result.exitCode).toBe(exitCode);
			expect(checkout.calls().slice(-2)).toEqual([
				expect.stringMatching(/ compose .* down -v$/),
				"down finished",
			]);
			expect(result.stderr).toContain("Containers stopped");
		});
	}
});

it("says who removed the stack when the command fails without it", async () => {
	// The incident: tests failed on ECONNREFUSED, the teardown said "No
	// resource found to remove", and the cause was in another process's log.
	// The fake lists nothing: the containers are gone by the time anyone looks.
	const checkout = stubbedCheckout("cigone");
	const { root } = checkout;
	// The command plays the sweep that removes the stack while it runs.
	const sweep = `require("node:fs").writeFileSync(${JSON.stringify(
		join(root, "home", ".buncargo", "events.json"),
	)}, JSON.stringify({ version: 1, events: [{ kind: "containers", at: new Date().toISOString(), projectName: process.env.COMPOSE_PROJECT_NAME, root: ${JSON.stringify(
		root,
	)}, runtime: "docker", reason: "owner gone for 16s", by: { command: "buncargo watchdog", pid: 4242, user: "ci", version: "12.4.0" } }] })); process.exit(3);`;

	const result = await checkout.run(["--", process.execPath, "-e", sweep]);

	expect(result.exitCode).toBe(3);
	expect(result.stderr).toContain(
		"buncargo's watchdog (pid 4242, user ci, buncargo 12.4.0) removed cigone",
	);
	expect(result.stderr).toContain(": owner gone for 16s");
});

it("claims its stack with an idle hold, so the sweep removes it after a SIGKILL", async () => {
	const checkout = stubbedCheckout("cihold", {
		config: ",options:{autoShutdown:false}",
	});
	const snapshot = join(checkout.root, "runs.snapshot.json");

	const result = await checkout.run([
		"--",
		"cp",
		join(checkout.root, "home", ".buncargo", "runs.json"),
		snapshot,
	]);

	expect(result.exitCode).toBe(0);
	const { runs } = JSON.parse(readFileSync(snapshot, "utf-8")) as {
		runs: RunEntry[];
	};
	expect(runs.map((run) => run.hold)).toEqual([
		{ kind: "timed", ms: 3 * 60 * 1000, inherited: false },
	]);
});

it("gives two runs in one checkout their own stacks", async () => {
	const checkout = stubbedCheckout("cipair");

	const results = await Promise.all([
		checkout.run(["--", "true"]),
		checkout.run(["--", "true"]),
	]);
	expect(results.map((result) => result.exitCode)).toEqual([0, 0]);

	// Each run's Compose calls, by the run that made them.
	const projects = new Map<string, Set<string>>();
	for (const line of checkout.calls()) {
		const [pid = "", ...args] = line.split(" ");
		const project = args[args.indexOf("-p") + 1];
		if (args[0] !== "compose" || !project) continue;
		projects.set(pid, (projects.get(pid) ?? new Set()).add(project));
	}
	const perRun = [...projects.values()].map((names) => [...names]);
	expect(perRun).toHaveLength(2);
	for (const names of perRun) {
		expect(names).toHaveLength(1);
		expect(names[0]).toMatch(/^cipair-buncargo-ci-[^-]+-ci-[0-9a-f]{6}$/);
	}
	expect(perRun[0]).not.toEqual(perRun[1]);
});

it("runs its stack on tmpfs and leaves no compose file behind", async () => {
	const checkout = stubbedCheckout("citmpfs", {
		onCall: `case "$*" in *" up "*) cat ${"$"}(dirname "$0")/.buncargo/docker-compose.ci-*.generated.yml >> "$(dirname "$0")/up.yml" ;; esac`,
	});

	const result = await checkout.run(["--", "true"]);

	expect(result.exitCode).toBe(0);
	const model = readFileSync(join(checkout.root, "up.yml"), "utf-8");
	expect(model).toContain('tmpfs:\n      - "/var/lib/postgresql/data"');
	expect(model).not.toContain("postgres_data");
	expect(
		readdirSync(join(checkout.root, ".buncargo")).filter((name) =>
			name.startsWith("docker-compose.ci-"),
		),
	).toEqual([]);
});

it("names a self-hosted runner in the project", async () => {
	const checkout = stubbedCheckout("cirunner");

	await checkout.run(["--", "true"], {
		RUNNER_ENVIRONMENT: "self-hosted",
		RUNNER_NAME: "r1",
	});

	expect(checkout.calls().join("\n")).toMatch(/ -p \S+-ci-[0-9a-f]{6}-r1 /);
});

it("holds a check slot from before the services start until teardown", async () => {
	// Records the slot's holder each time the stack comes up or down.
	const checkout = stubbedCheckout("cislot", {
		onCall: `case "$*" in *" up "*|*" down "*) cat "$HOME/.buncargo/check-slots/0.lock" >> "$(dirname "$0")/holders"; echo >> "$(dirname "$0")/holders" ;; esac`,
	});
	const result = await checkout.run(["--slot", "--", "true"], {
		// A slot is skipped in CI, and this suite runs in CI too.
		...NOT_CI,
		BUNCARGO_CHECK_SLOTS: "1",
	});

	expect(result.exitCode).toBe(0);
	const holders = readFileSync(join(checkout.root, "holders"), "utf-8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as { label: string });
	expect(holders.map((holder) => holder.label)).toEqual(["ci true", "ci true"]);
	expect(
		readFileSync(
			join(checkout.root, "home", ".buncargo", "check-slots", "0.lock"),
			"utf8",
		),
	).toBe("");
});

it("pushes the Prisma schema instead of migrating with --schema=push", async () => {
	const checkout = stubbedCheckout("cipush", { config: ",prisma:{}" });
	recordingPrisma(checkout.root);

	const result = await checkout.run(["--schema=push", "--migrate"]);

	expect(result.exitCode).toBe(0);
	expect(readFileSync(join(checkout.root, "prisma.log"), "utf-8")).toBe(
		"db push\n",
	);
});

it("prints what its own commands print on stderr, leaving stdout to the command", async () => {
	const checkout = stubbedCheckout("cicmdout", {
		config: ",prisma:{generate:'echo generated'},seed:{command:'echo seeded'}",
	});
	recordingPrisma(checkout.root);

	const result = await checkout.run(["--seed", "--", "printf", "ok"]);

	expect(result.exitCode).toBe(0);
	expect(result.stdout).toBe("ok");
	expect(result.stderr).toContain("generated");
	expect(result.stderr).toContain("seeded");
	expect(result.stderr).toContain("Containers stopped");
});

describe("ci --seed", () => {
	const TWO_SERVICES =
		"{postgres:{port:5432,healthCheck:false},redis:{port:6379,healthCheck:false}}";
	const APPS = ",apps:{api:{port:3000,devCommand:false}}";
	const seedBlock = (rest = "") =>
		`,seed:{command:'touch seeded; exit 7'${rest}}`;

	for (const apps of [[], ["--apps=api"]]) {
		it(`exits with a failed seed's code before the command without services${apps.map((flag) => ` and with ${flag}`).join("")}`, async () => {
			const checkout = stubbedCheckout("ciseed", {
				services: "{}",
				config: APPS + seedBlock(",requiredServices:[]"),
			});

			const result = await checkout.run([
				"--seed",
				...apps,
				"--",
				"touch",
				"ran",
			]);

			expect(result.exitCode).toBe(7);
			expect(existsSync(join(checkout.root, "seeded"))).toBe(true);
			expect(existsSync(join(checkout.root, "ran"))).toBe(false);
		});

		for (const { name, services, config, args = [], error } of [
			{
				name: "a config without a seed block",
				services: "{}",
				config: "",
				error: "--seed needs a seed block",
			},
			{
				name: "a seed with no service to run against",
				services: "{}",
				config: seedBlock(),
				error: "this selection starts none",
			},
			{
				name: "--services without what the seed needs",
				services: TWO_SERVICES,
				config: seedBlock(",requiredServices:['postgres']"),
				args: ["--services=redis"],
				error: "--seed needs postgres",
			},
		]) {
			it(`refuses ${name}${apps.map((flag) => ` with ${flag}`).join("")} before anything starts`, async () => {
				const checkout = stubbedCheckout("ciseed", {
					services,
					config: APPS + config,
				});

				const result = await checkout.run([
					"--seed",
					...args,
					...apps,
					"--",
					"touch",
					"ran",
				]);

				expect(result.exitCode).toBe(1);
				expect(result.stderr).toContain(error);
				expect(existsSync(join(checkout.root, "docker.log"))).toBe(false);
				expect(existsSync(join(checkout.root, "ran"))).toBe(false);
			});
		}
	}

	it("exits with the code of a seed that failed after its afterApps", async () => {
		const [port] = freePorts(1);
		const checkout = stubbedCheckout("ciseed", {
			services: "{}",
			config: `,apps:{api:{port:${port},devCommand:'bun server.ts'}}${seedBlock(",afterApps:['api']")}`,
		});
		writeFileSync(
			join(checkout.root, "server.ts"),
			"Bun.serve({ port: Number(process.env.PORT), fetch: () => new Response() });",
		);

		const result = await checkout.run(["--seed", "--", "touch", "ran"]);

		expect(result.exitCode).toBe(7);
		expect(existsSync(join(checkout.root, "ran"))).toBe(false);
	});

	it("counts the services --services brings up through dependsOn", async () => {
		const checkout = stubbedCheckout("ciseed", {
			services:
				"{postgres:{port:5432,healthCheck:false},redis:{port:6379,healthCheck:false,docker:{image:'redis',depends_on:['postgres']}}}",
			config: ",seed:{command:'touch seeded',requiredServices:['postgres']}",
		});

		const result = await checkout.run(["--seed", "--services=redis"]);

		expect(result.exitCode).toBe(0);
		expect(existsSync(join(checkout.root, "seeded"))).toBe(true);
	});

	it("runs the seed even when seed.check says the data is there", async () => {
		const checkout = stubbedCheckout("ciseed", {
			config: ",seed:{command:'touch seeded',check:()=>false}",
		});

		const result = await checkout.run(["--seed"]);

		expect(result.exitCode).toBe(0);
		expect(existsSync(join(checkout.root, "seeded"))).toBe(true);
	});
});

describe("ci --migrate-check", () => {
	const cases = [
		{ name: "runs the command when they match", prisma: 0, exitCode: 0 },
		{
			name: "exits 2 before the command when they differ",
			prisma: 2,
			exitCode: 2,
		},
	];

	for (const { name, prisma, exitCode } of cases) {
		it(`checks the migrations inside its own stack and ${name}`, async () => {
			// Lists one container for the service, where the shadow database
			// is created.
			const checkout = stubbedCheckout("cimc", {
				onCall: `case "$*" in "ps "*) echo cid1 ;; esac`,
				config: ",prisma:{}",
			});
			recordingPrisma(checkout.root, prisma);
			const marker = join(checkout.root, "command-ran");

			const result = await checkout.run([
				"--migrate-check",
				"--",
				"touch",
				marker,
			]);

			expect(result.exitCode).toBe(exitCode);
			expect(existsSync(marker)).toBe(exitCode === 0);
			expect(readFileSync(join(checkout.root, "prisma.log"), "utf-8")).toBe(
				"migrate diff --from-migrations prisma/migrations --to-schema prisma/schema.prisma --exit-code\n",
			);
			// Every container call, the shadow database's included, is the ci
			// stack's, and it comes down: no dev stack is started or left.
			const calls = checkout.calls();
			const projects = new Set(
				Array.from(
					calls.join("\n").matchAll(/(?: -p |compose\.project=)(\S+)/g),
					(match) => match[1],
				),
			);
			expect([...projects]).toHaveLength(1);
			expect([...projects][0]).toMatch(/-ci-[0-9a-f]{6}$/);
			expect(calls.some((line) => / exec cid1 .*createdb/.test(line))).toBe(
				true,
			);
			expect(calls.findLast((line) => line.includes(" compose "))).toEndWith(
				" down -v",
			);
		});
	}
});

it("builds, starts and health-checks --apps with --build, runs the command, and stops them", async () => {
	// The server refuses to start unless the build ran first, and records its
	// pid so the test can see it gone after the teardown.
	const checkout = stubbedCheckout("ciapps", {
		config: `,apps:{api:{port:3000,devCommand:'exit 1',buildCommand:'touch built',prodCommand:'bun server.ts',healthEndpoint:'/health'}}`,
	});
	writeFileSync(
		join(checkout.root, "server.ts"),
		`import { existsSync, writeFileSync } from "node:fs";
if (!existsSync("built")) process.exit(1);
writeFileSync("server.pid", String(process.pid));
Bun.serve({ port: Number(process.env.PORT), fetch: () => new Response("prod") });
`,
	);
	const fetched = join(checkout.root, "fetched");

	const result = await checkout.run([
		"--apps=api",
		"--build",
		"--",
		process.execPath,
		"-e",
		`require("node:fs").writeFileSync(${JSON.stringify(fetched)}, await (await fetch(process.env.API_URL)).text())`,
	]);

	expect(result.exitCode).toBe(0);
	expect(readFileSync(fetched, "utf-8")).toBe("prod");
	const pid = Number(readFileSync(join(checkout.root, "server.pid"), "utf-8"));
	expect(() => process.kill(pid, 0)).toThrow();
});

it("publishes on Docker-assigned ports and uses the ones it reads back", async () => {
	// Stands in for the port Docker picked: readiness passes only by
	// connecting here, never to the claimed port.
	const assigned = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: { data() {} },
	});
	// Keeps the model `up` was given, and lists the service on the
	// assigned port under the project `up` named.
	const checkout = stubbedCheckout("ciassign", {
		onCall: `dir=$(dirname "$0")
case "$*" in
  *" up "*) cat "$dir"/.buncargo/docker-compose.ci-*.generated.yml > "$dir/up.yml"
    for a; do [ "$prev" = "-p" ] && echo "$a" > "$dir/project"; prev=$a; done ;;
  "ps "*) [ -f "$dir/project" ] && printf 'cid1\\tpg\\trunning\\tUp 1 second\\t127.0.0.1:${assigned.port}->5432/tcp\\tp\\t\\t%s\\t\\t\\tpostgres\\t\\n' "$(cat "$dir/project")" ;;
esac`,
		config: ",prisma:{}",
		services: "{postgres:{port:5432,healthCheck:'tcp',healthTimeout:2000}}",
	});
	stubPrisma(
		checkout.root,
		`echo "$DATABASE_URL" >> "${checkout.root}/migrated"\n`,
	);
	const seen = join(checkout.root, "env");

	try {
		const result = await checkout.run([
			"--migrate",
			"--",
			"sh",
			"-c",
			`echo "$POSTGRES_PORT" > "${seen}"`,
		]);

		expect(result.exitCode).toBe(0);
		expect(readFileSync(join(checkout.root, "up.yml"), "utf-8")).toContain(
			'- "127.0.0.1::5432"',
		);
		expect(readFileSync(seen, "utf-8").trim()).toBe(String(assigned.port));
		const migrated = readFileSync(join(checkout.root, "migrated"), "utf-8");
		expect(migrated).toContain(`:${assigned.port}/`);
	} finally {
		assigned.stop(true);
	}
});

it("seeds seed.afterApps once before dependent --apps and keeps stdout pure", async () => {
	const [emuPort, webPort] = freePorts(2);
	// No services; the config written below replaces the stub's.
	const checkout = stubbedCheckout("ciafter", { services: "{}" });
	const { root } = checkout;
	const eventsFile = join(root, "events.log");
	const seedStateFile = join(root, "seeded.txt");

	writeFileSync(
		join(root, "emu.ts"),
		`import { appendFileSync } from "node:fs";
const port = Number(process.env.PORT);
appendFileSync(${JSON.stringify(eventsFile)}, "emu:start\\n");
const server = Bun.serve({ port, hostname: "127.0.0.1", fetch: () => new Response("emu-ok") });
console.log("EMULATOR_READY");
const stop = () => { server.stop(true); process.exit(0); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);`,
	);
	writeFileSync(
		join(root, "web.ts"),
		`import { appendFileSync, existsSync, readFileSync } from "node:fs";
const port = Number(process.env.PORT);
const seeded = existsSync(${JSON.stringify(seedStateFile)}) ? readFileSync(${JSON.stringify(seedStateFile)}, "utf8").trim() : "unseeded";
appendFileSync(${JSON.stringify(eventsFile)}, "web:start:" + seeded + "\\n");
const server = Bun.serve({ port, hostname: "127.0.0.1", fetch: () => new Response("web:" + seeded) });
const stop = () => { server.stop(true); process.exit(0); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);`,
	);
	writeFileSync(
		join(root, "seed.ts"),
		`import { appendFileSync, writeFileSync } from "node:fs";
const res = await fetch(process.env.EMULATOR_URL);
appendFileSync(${JSON.stringify(eventsFile)}, "seed:" + (await res.text()) + "\\n");
writeFileSync(${JSON.stringify(seedStateFile)}, "seeded-ok");
console.log("SEED_STDOUT_NOISE");`,
	);
	writeFileSync(
		join(root, "dev.config.ts"),
		`export default {
			projectPrefix: "ciafter",
			services: {},
			apps: {
				emulator: {
					port: ${emuPort},
					devCommand: ${JSON.stringify(`${process.execPath} emu.ts`)},
					readyWhen: /EMULATOR_READY/,
				},
				web: {
					port: ${webPort},
					devCommand: ${JSON.stringify(`${process.execPath} web.ts`)},
					startAfter: ["emulator"],
				},
			},
			seed: {
				afterApps: ["emulator"],
				command: ${JSON.stringify(`${process.execPath} seed.ts`)},
			},
		};`,
	);

	const result = await checkout.run([
		"--seed",
		"--apps=web",
		"--",
		process.execPath,
		"-e",
		`const body = await (await fetch(process.env.WEB_URL)).text(); process.stdout.write("CMD:" + body + "\\n");`,
	]);

	expect(result.exitCode).toBe(0);
	// Stdout belongs solely to the wrapped command (no app or seed noise).
	expect(result.stdout).toBe("CMD:web:seeded-ok\n");
	// Emulator started exactly once, seeded before web booted, and web saw seeded data.
	const events = readFileSync(eventsFile, "utf8").trim().split("\n");
	expect(events).toEqual(["emu:start", "seed:emu-ok", "web:start:seeded-ok"]);
}, 30_000);
